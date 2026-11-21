import { randomUUID } from 'node:crypto';
import type { PrismaClient, Prisma } from '../../generated/prisma/client.js';
import type { RemoteContract } from '../../infra/payments/premium-payment-provider.js';
import { serializableTransaction } from '../../infra/database/transaction.js';
import { HttpError } from '../../http/errors.js';
import { PremiumProcessingError } from '../premium/premium.errors.js';
import { assertContractTerms } from '../premium/premium-contract.js';
import { currentSubscription } from './subscriptions.repository.js';

export const cancellationLeaseMs = 300000;
export const cancellationMaxAttempts = 8;
export const cancellationBackoff = (attempt: number, random = Math.random) =>
  Math.min(900000, 5000 * 2 ** Math.min(attempt, 8)) * (0.75 + random() * 0.25);
export type CancellationJob = Prisma.PremiumCancellationGetPayload<{
  include: { subscription: true };
}>;

export class CancellationRepository {
  constructor(readonly db: PrismaClient) {}

  async reserve(userId: string, key: string, now = new Date()) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await serializableTransaction(this.db, async (tx) => {
          const previous = await tx.premiumCancellationRequest.findUnique({
            where: { userId_key: { userId, key } },
          });
          let id = previous?.cancellationId;
          if (!id) {
            const subscription = await currentSubscription(tx, userId);
            if (!subscription)
              throw new HttpError(
                404,
                'Not Found',
                'SUBSCRIPTION_NOT_FOUND',
                'No Premium subscription was found',
              );
            if (!subscription.providerSubscriptionId)
              throw new HttpError(
                409,
                'Conflict',
                'SUBSCRIPTION_NOT_CONFIRMED',
                'The provider contract must be identified before cancellation',
              );
            let operation = subscription.cancellation;
            if (!operation)
              operation = await tx.premiumCancellation.create({
                data: { subscriptionId: subscription.id, nextAttemptAt: now },
              });
            else if (['FAILED', 'REVIEW_REQUIRED'].includes(operation.status))
              operation = await tx.premiumCancellation.update({
                where: { id: operation.id },
                data: {
                  status: 'PENDING_VERIFICATION',
                  attempts: 0,
                  lastErrorCode: null,
                  failureStatus: null,
                  nextAttemptAt: now,
                  leaseToken: null,
                  leaseUntil: null,
                },
              }); // A NEW key is an explicit request to recover; never reset dispatched uncertainty.
            id = operation.id;
            await tx.premiumCancellationRequest.create({
              data: { userId, key, cancellationId: id },
            });
          }
          const operation = await tx.premiumCancellation.findUniqueOrThrow({
            where: { id },
            include: { subscription: true },
          });
          if (operation.subscription.userId !== userId)
            throw new PremiumProcessingError('CANCELLATION_OWNERSHIP_MISMATCH');
          if (
            operation.status !== 'PENDING_VERIFICATION' ||
            (operation.leaseUntil && operation.leaseUntil > now)
          )
            return { operation, acquired: false };
          return {
            operation: await tx.premiumCancellation.update({
              where: { id },
              data: {
                leaseToken: randomUUID(),
                leaseUntil: new Date(now.getTime() + cancellationLeaseMs),
                attempts: { increment: 1 },
              },
              include: { subscription: true },
            }),
            acquired: true,
          };
        });
      } catch (error) {
        if (
          attempt < 3 &&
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

  async claim(now = new Date()): Promise<CancellationJob | null> {
    return serializableTransaction(this.db, async (tx) => {
      const token = randomUUID();
      const ids = await tx.$queryRaw<{ id: string }[]>`
        UPDATE "PremiumCancellation" SET "leaseToken" = ${token}::uuid,
          "leaseUntil" = ${new Date(now.getTime() + cancellationLeaseMs)}, "attempts" = "attempts" + 1,
          "updatedAt" = ${now}
        WHERE "id" = (SELECT "id" FROM "PremiumCancellation"
          WHERE "status" IN ('PENDING_VERIFICATION', 'REVIEW_REQUIRED') AND "nextAttemptAt" <= ${now}
          AND ("leaseUntil" IS NULL OR "leaseUntil" <= ${now})
          ORDER BY "nextAttemptAt", "id" LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING "id"`;
      return ids[0]
        ? tx.premiumCancellation.findUniqueOrThrow({
            where: { id: ids[0].id },
            include: { subscription: true },
          })
        : null;
    });
  }

  active(job: CancellationJob) {
    return this.db.premiumCancellation.findFirst({
      where: {
        id: job.id,
        leaseToken: job.leaseToken,
        status: 'PENDING_VERIFICATION',
        leaseUntil: { gt: new Date() },
      },
    });
  }

  dispatch(job: CancellationJob) {
    return this.db.premiumCancellation.updateMany({
      where: {
        id: job.id,
        leaseToken: job.leaseToken,
        status: 'PENDING_VERIFICATION',
        leaseUntil: { gt: new Date() },
      },
      data: { mutationDispatched: true },
    });
  }

  async confirm(
    job: CancellationJob,
    remote: RemoteContract,
    collectorId: string,
    now = new Date(),
  ) {
    return serializableTransaction(this.db, async (tx) => {
      const operation = await tx.premiumCancellation.findUniqueOrThrow({ where: { id: job.id } });
      if (operation.status === 'CONFIRMED') return true;
      if (operation.leaseToken !== job.leaseToken) return false;
      await tx.$queryRaw`SELECT "id" FROM "PremiumSubscription" WHERE "id" = ${job.subscriptionId}::uuid FOR UPDATE`;
      const subscription = await tx.premiumSubscription.findUniqueOrThrow({
        where: { id: job.subscriptionId },
      });
      assertContractTerms(subscription, remote, collectorId);
      if (subscription.userId !== job.subscription.userId || remote.status !== 'cancelled')
        throw new PremiumProcessingError('CANCELLATION_CONFIRMATION_MISMATCH');
      if (
        subscription.providerUpdatedAt &&
        subscription.providerUpdatedAt >= remote.updatedAt &&
        subscription.providerStatus !== 'cancelled'
      )
        throw new PremiumProcessingError('CANCELLATION_STALE_REMOTE_STATE', true);
      await tx.premiumSubscription.update({
        where: { id: subscription.id },
        data: {
          status: 'CANCELED',
          providerStatus: 'cancelled',
          providerUpdatedAt:
            subscription.providerUpdatedAt && subscription.providerUpdatedAt > remote.updatedAt
              ? subscription.providerUpdatedAt
              : remote.updatedAt,
        },
      });
      await tx.premiumCancellation.update({
        where: { id: job.id },
        data: {
          status: 'CONFIRMED',
          confirmedAt: now,
          leaseToken: null,
          leaseUntil: null,
          lastErrorCode: null,
          failureStatus: null,
        },
      });
      return true;
    });
  }

  finish(
    job: CancellationJob,
    code: string,
    mode: 'failed' | 'pending' | 'review',
    failureStatus = 502,
    now = new Date(),
    retryAfterMs = 0,
  ) {
    const review =
      mode === 'review' || (mode === 'pending' && job.attempts >= cancellationMaxAttempts);
    return this.db.premiumCancellation.updateMany({
      where: { id: job.id, leaseToken: job.leaseToken, status: { not: 'CONFIRMED' } },
      data: {
        status: mode === 'failed' ? 'FAILED' : review ? 'REVIEW_REQUIRED' : 'PENDING_VERIFICATION',
        lastErrorCode: code,
        failureStatus: mode === 'failed' ? failureStatus : null,
        leaseToken: null,
        leaseUntil: null,
        ...(mode === 'failed' ? { mutationDispatched: false } : {}),
        nextAttemptAt: new Date(
          now.getTime() +
            Math.max(
              retryAfterMs > 0
                ? retryAfterMs +
                    Math.round(Math.random() * Math.min(5000, Math.max(1000, retryAfterMs * 0.1)))
                : 0,
              review ? 21600000 : cancellationBackoff(job.attempts),
            ),
        ),
      },
    });
  }

  findForUser(id: string, userId: string) {
    return this.db.premiumCancellation.findFirstOrThrow({
      where: { id, subscription: { userId } },
      include: { subscription: true },
    });
  }
}
