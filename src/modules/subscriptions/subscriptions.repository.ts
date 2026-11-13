import { randomUUID } from 'node:crypto';
import type { PremiumSubscription, PrismaClient, Prisma } from '../../generated/prisma/client.js';
import { serializableTransaction } from '../../infra/database/transaction.js';
import { ConflictError, HttpError } from '../../http/errors.js';
import { IdempotencyRepository } from '../idempotency/idempotency.repository.js';
import {
  subscriptionResponse,
  type StartSubscriptionInput,
  type SubscriptionHttpResult,
} from './subscriptions.dto.js';

const operation = 'premium.subscription.start';
const openStatuses = [
  'CREATING',
  'PENDING',
  'RECONCILIATION_REQUIRED',
  'ACTIVE',
  'PAUSED',
] as const;

export const currentSubscription = async (
  db: Pick<Prisma.TransactionClient, 'premiumSubscription'>,
  userId: string,
) =>
  (await db.premiumSubscription.findFirst({
    where: { userId, status: { in: [...openStatuses] } },
    include: { cancellation: true },
  })) ??
  db.premiumSubscription.findFirst({
    where: { userId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    include: { cancellation: true },
  });

export interface SubscriptionReservation {
  created: boolean;
  subscription: PremiumSubscription | null;
  replay?: SubscriptionHttpResult;
}

export class SubscriptionsRepository {
  constructor(private readonly db: PrismaClient) {}

  listPlans() {
    return this.db.subscriptionPlan.findMany({
      where: { enabled: true },
      orderBy: [{ code: 'asc' }, { id: 'asc' }],
    });
  }

  async current(userId: string) {
    return currentSubscription(this.db, userId);
  }

  find(id: string) {
    return this.db.premiumSubscription.findUnique({ where: { id } });
  }

  async reserve(
    userId: string,
    key: string,
    hash: string,
    input: StartSubscriptionInput,
    backUrl: string,
  ): Promise<SubscriptionReservation> {
    // P2002 can come from the active-user fence OR the request key. Re-read only
    // after the losing transaction has rolled back; never make an external call here.
    for (let attempt = 0; ; attempt++) {
      try {
        return await serializableTransaction(this.db, async (tx) => {
          const scope = { actorId: userId, operation, key };
          const replay = await new IdempotencyRepository(tx).find(scope, hash);
          if (replay)
            return {
              created: false,
              subscription: null,
              replay: { status: replay.responseStatus, body: replay.responseBody },
            };
          const previous = await tx.premiumSubscription.findUnique({
            where: { userId_idempotencyKey: { userId, idempotencyKey: key } },
          });
          if (previous) {
            if (previous.requestHash !== hash)
              throw new ConflictError(
                'The idempotency key was already used for a different request',
                'IDEMPOTENCY_KEY_REUSED',
              );
            return { created: false, subscription: previous };
          }
          const plan = await tx.subscriptionPlan.findUnique({ where: { id: input.planId } });
          if (!plan?.enabled)
            throw new HttpError(404, 'Not Found', 'PLAN_NOT_FOUND', 'Subscription plan not found');
          const existing = await tx.premiumSubscription.findFirst({
            where: { userId, status: { in: [...openStatuses] } },
          });
          if (existing)
            throw new ConflictError(
              'There is already an ongoing or active Premium subscription. Consult its current state.',
              'PREMIUM_SUBSCRIPTION_EXISTS',
            );
          const subscription = await tx.premiumSubscription.create({
            data: {
              id: randomUUID(),
              userId,
              planId: plan.id,
              planName: plan.name,
              amountMinor: plan.amountMinor,
              currency: plan.currency,
              frequency: plan.frequency,
              interval: plan.interval,
              payerEmail: input.payerEmail,
              backUrl,
              idempotencyKey: key,
              requestHash: hash,
            },
          });
          return { created: true, subscription };
        });
      } catch (error) {
        if (
          attempt < 2 &&
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'P2002'
        )
          continue;
        throw error;
      }
    }
  }

  async confirm(
    id: string,
    remote: { id: string; status: string; checkoutUrl: string },
    reconciled = false,
  ): Promise<SubscriptionHttpResult> {
    return serializableTransaction(this.db, async (tx) => {
      const row = await tx.premiumSubscription.findUniqueOrThrow({ where: { id } });
      const scope = { actorId: row.userId, operation, key: row.idempotencyKey };
      const idem = new IdempotencyRepository(tx);
      const cached = await idem.find(scope, row.requestHash);
      if (cached) return { status: cached.responseStatus, body: cached.responseBody };
      if (row.providerSubscriptionId && row.providerSubscriptionId !== remote.id)
        throw new ConflictError(
          'Provider subscription identity does not match',
          'SUBSCRIPTION_RECONCILIATION_AMBIGUOUS',
        );
      if (!['CREATING', 'RECONCILIATION_REQUIRED'].includes(row.status))
        return { status: 200, body: { data: subscriptionResponse(row) } };
      const updated = await tx.premiumSubscription.update({
        where: { id },
        data: {
          status: 'PENDING',
          providerSubscriptionId: remote.id,
          providerStatus: remote.status,
          checkoutUrl: remote.checkoutUrl,
          lastErrorCode: null,
          ...(reconciled ? { lastReconciledAt: new Date() } : {}),
        },
      });
      // Creation/authorization never sets ACTIVE or emits a benefits event.
      const body = { data: subscriptionResponse(updated) };
      await idem.complete(scope, row.requestHash, { status: 201, body });
      return { status: 201, body };
    });
  }

  async flag(
    id: string,
    status: 'FAILED' | 'RECONCILIATION_REQUIRED',
    code: string,
    reconciled = false,
  ) {
    await this.db.premiumSubscription.updateMany({
      where: { id, status: { in: ['CREATING', 'RECONCILIATION_REQUIRED'] } },
      data: {
        status,
        lastErrorCode: code,
        ...(reconciled ? { lastReconciledAt: new Date() } : {}),
      },
    });
    return this.db.premiumSubscription.findUniqueOrThrow({ where: { id } });
  }
}
