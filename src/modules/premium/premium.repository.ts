import { randomUUID } from 'node:crypto';
import type {
  PrismaClient,
  MercadoPagoNotification,
  PremiumSubscription,
} from '../../generated/prisma/client.js';
import type { RemoteContract } from '../../infra/payments/premium-payment-provider.js';
import { serializableTransaction } from '../../infra/database/transaction.js';
import { currentCoverage } from './premium-periods.js';
import { PremiumProcessingError, retryDelay } from './premium.errors.js';
import { confirmCancellationIntent } from '../subscriptions/cancellation-state.js';
import { notificationAccredited } from '../../infra/notification-timing.js';

export type NotificationTopic =
  'payment' | 'subscription_preapproval' | 'subscription_authorized_payment';
export interface VerifiedCharge {
  subscriptionId: string;
  providerSubscriptionId: string;
  providerPaymentId: string;
  providerInvoiceId: string;
  amountMinor: bigint;
  currency: string;
  approvedAt: Date;
  startsAt: Date;
  endsAt: Date;
}
export interface ReconciliationClaim {
  id: string;
  token: string;
  attempts: number;
}

export class PremiumRepository {
  constructor(readonly db: PrismaClient) {}

  inspectionSnapshot(id: string) {
    // Separate from reconciliation: consistent local reads, with PostgreSQL
    // itself rejecting accidental writes inside this transaction.
    return this.db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        const subscription = await tx.premiumSubscription.findUnique({
          where: { id },
          select: {
            id: true,
            provider: true,
            providerSubscriptionId: true,
            status: true,
            providerStatus: true,
            providerUpdatedAt: true,
            lastReconciledAt: true,
            amountMinor: true,
            currency: true,
            frequency: true,
            interval: true,
          },
        });
        if (!subscription) return null;
        const payments = await tx.premiumPayment.findMany({
          where: { subscriptionId: id },
          orderBy: [{ approvedAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            providerPaymentId: true,
            providerInvoiceId: true,
            amountMinor: true,
            currency: true,
            approvedAt: true,
            period: { select: { id: true, startsAt: true, endsAt: true } },
          },
        });
        return { subscription, payments };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  async receive(topic: NotificationTopic, resourceId: string, now = new Date()) {
    // Atomic conflict update: duplicate deliveries cannot move an outstanding retry earlier.
    const rows = await this.db.$queryRaw<MercadoPagoNotification[]>`
      INSERT INTO "MercadoPagoNotification" (id, topic, "resourceId", "firstReceivedAt", "lastReceivedAt", "nextAttemptAt")
      VALUES (${randomUUID()}::uuid, ${topic}, ${resourceId}, ${now}, ${now}, ${now})
      ON CONFLICT (topic, "resourceId") DO UPDATE SET
        "requestedGeneration" = "MercadoPagoNotification"."requestedGeneration" + 1,
        "lastReceivedAt" = ${now},
        "nextAttemptAt" = CASE WHEN "MercadoPagoNotification"."requestedGeneration" <= "MercadoPagoNotification"."processedGeneration"
          THEN ${now} ELSE "MercadoPagoNotification"."nextAttemptAt" END
      RETURNING *`;
    return rows[0]!;
  }

  async claim(now = new Date()): Promise<MercadoPagoNotification | null> {
    const token = randomUUID();
    return serializableTransaction(this.db, async (tx) => {
      const rows = await tx.$queryRaw<MercadoPagoNotification[]>`
        UPDATE "MercadoPagoNotification" SET "leaseToken" = ${token}::uuid,
          "leaseUntil" = ${new Date(now.getTime() + 120000)}, "attempts" = "attempts" + 1
        WHERE "id" = (
          SELECT "id" FROM "MercadoPagoNotification"
          WHERE "requestedGeneration" > "processedGeneration" AND "nextAttemptAt" <= ${now}
            AND "requestedGeneration" > "blockedGeneration"
            AND ("leaseUntil" IS NULL OR "leaseUntil" <= ${now})
          ORDER BY "nextAttemptAt", "id" LIMIT 1 FOR UPDATE SKIP LOCKED
        ) RETURNING *`;
      return rows[0] ?? null;
    });
  }

  finish(
    receipt: MercadoPagoNotification,
    error: string | null,
    now = new Date(),
    blocked = false,
    delayMs?: number,
  ) {
    return this.db.mercadoPagoNotification.updateMany({
      where: { id: receipt.id, leaseToken: receipt.leaseToken },
      data: {
        leaseToken: null,
        leaseUntil: null,
        lastErrorCode: error,
        ...(blocked ? { blockedGeneration: receipt.requestedGeneration } : {}),
        ...(error
          ? {
              nextAttemptAt: new Date(now.getTime() + (delayMs ?? retryDelay(receipt.attempts))),
            }
          : { processedGeneration: receipt.requestedGeneration, attempts: 0, nextAttemptAt: now }),
      },
    });
  }

  async dueSubscription(now = new Date()): Promise<ReconciliationClaim | null> {
    // A scheduling claim, not a financial mutation. A crashed worker is retried
    // within 15 minutes. All financial writes below have independent DB fences.
    const token = randomUUID();
    return serializableTransaction(this.db, async (tx) => {
      const rows = await tx.$queryRaw<{ id: string; paymentReconcileAttempts: number }[]>`
        UPDATE "PremiumSubscription" SET "nextPaymentReconcileAt" = ${new Date(now.getTime() + 900000)},
          "paymentReconcileToken" = ${token}::uuid, "paymentReconcileAttempts" = "paymentReconcileAttempts" + 1
        WHERE "id" = (SELECT "id" FROM "PremiumSubscription"
          WHERE NOT "paymentReconcileBlocked" AND "paymentReconcileClosedAt" IS NULL AND "nextPaymentReconcileAt" <= ${now} AND ("providerSubscriptionId" IS NOT NULL OR (
            "status" IN ('CREATING', 'RECONCILIATION_REQUIRED') AND "createdAt" <= ${new Date(now.getTime() - 120000)}))
          ORDER BY "nextPaymentReconcileAt", "id" LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING "id", "paymentReconcileAttempts"`;
      return rows[0] ? { id: rows[0].id, token, attempts: rows[0].paymentReconcileAttempts } : null;
    });
  }

  reconciliationFailed(
    claim: ReconciliationClaim,
    code: string,
    blocked: boolean,
    now = new Date(),
    delayMs?: number,
  ) {
    return this.db.premiumSubscription.updateMany({
      where: { id: claim.id, paymentReconcileToken: claim.token },
      data: {
        paymentReconcileToken: null,
        paymentReconcileBlocked: blocked,
        paymentReconcileErrorCode: code,
        nextPaymentReconcileAt: new Date(now.getTime() + (delayMs ?? retryDelay(claim.attempts))),
      },
    });
  }

  reconciliationComplete(
    id: string,
    claim?: ReconciliationClaim,
    now = new Date(),
    close = false,
    intervalMs = 900000,
  ) {
    return this.db.premiumSubscription.updateMany({
      where: {
        id,
        ...(claim ? { paymentReconcileToken: claim.token } : {}),
        ...(close
          ? {
              providerStatus: 'cancelled',
              providerUpdatedAt: { lte: new Date(now.getTime() - 7 * 86400000) },
            }
          : {}),
      },
      data: {
        lastReconciledAt: now,
        paymentReconcileClosedAt: close ? now : null,
        paymentReconcileToken: null,
        paymentReconcileAttempts: 0,
        paymentReconcileBlocked: false,
        paymentReconcileErrorCode: null,
        nextPaymentReconcileAt: new Date(now.getTime() + intervalMs),
      },
    });
  }

  async retryBlockedNotifications(id: string) {
    // Explicit operational recovery after a successful manual reconciliation.
    // Requeue only receipts proven to belong to this local subscription.
    const subscription = await this.db.premiumSubscription.findUniqueOrThrow({ where: { id } });
    const payments = await this.db.premiumPayment.findMany({
      where: { subscriptionId: id },
      select: { providerInvoiceId: true, providerPaymentId: true },
    });
    return this.db.mercadoPagoNotification.updateMany({
      where: {
        blockedGeneration: { gte: this.db.mercadoPagoNotification.fields.requestedGeneration },
        OR: [
          {
            topic: 'subscription_preapproval',
            resourceId: subscription.providerSubscriptionId ?? '',
          },
          {
            topic: 'subscription_authorized_payment',
            resourceId: { in: payments.map((p) => p.providerInvoiceId) },
          },
          { topic: 'payment', resourceId: { in: payments.map((p) => p.providerPaymentId) } },
        ],
      },
      data: { blockedGeneration: 0, attempts: 0, lastErrorCode: null, nextAttemptAt: new Date() },
    });
  }

  async syncContract(expected: PremiumSubscription, contract: RemoteContract) {
    return serializableTransaction(this.db, async (tx) => {
      const row = await tx.premiumSubscription.findUniqueOrThrow({ where: { id: expected.id } });
      if (
        row.userId !== expected.userId ||
        row.providerSubscriptionId !== contract.id ||
        row.id !== contract.externalReference ||
        row.provider !== 'MERCADO_PAGO' ||
        row.amountMinor !== contract.amountMinor ||
        row.currency !== contract.currency ||
        row.frequency !== contract.frequency ||
        row.interval !== contract.interval
      )
        throw new PremiumProcessingError('PAYMENT_SUBSCRIPTION_MISMATCH');
      if (row.providerUpdatedAt && row.providerUpdatedAt > contract.updatedAt) return;
      if (row.providerUpdatedAt?.getTime() === contract.updatedAt.getTime()) {
        if (row.providerStatus !== contract.status)
          throw new PremiumProcessingError('MP_STATUS_VERSION_CONFLICT');
        if (contract.status === 'cancelled') {
          await tx.premiumSubscription.update({
            where: { id: row.id },
            data: { status: 'CANCELED' },
          });
          await confirmCancellationIntent(tx, row.id);
        }
        return;
      }
      await tx.premiumSubscription.update({
        where: { id: row.id },
        data: {
          providerStatus: contract.status,
          providerUpdatedAt: contract.updatedAt,
          paymentReconcileClosedAt: null,
          ...(contract.status === 'cancelled' ? { status: 'CANCELED' } : {}),
        },
      });
      if (contract.status === 'cancelled') await confirmCancellationIntent(tx, row.id);
    });
  }

  async record(charge: VerifiedCharge) {
    // Serialize per subscription; retries cannot create a second payment/period.
    const result = await serializableTransaction(this.db, async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "PremiumSubscription" WHERE "id" = ${charge.subscriptionId}::uuid FOR UPDATE`;
      const subscription = await tx.premiumSubscription.findUniqueOrThrow({
        where: { id: charge.subscriptionId },
      });
      if (
        subscription.providerSubscriptionId !== charge.providerSubscriptionId ||
        subscription.amountMinor !== charge.amountMinor ||
        subscription.currency !== charge.currency
      )
        throw new PremiumProcessingError('PAYMENT_SUBSCRIPTION_MISMATCH');
      const previous = await tx.premiumPayment.findFirst({
        where: {
          OR: [
            { providerPaymentId: charge.providerPaymentId },
            { providerInvoiceId: charge.providerInvoiceId },
          ],
        },
      });
      if (previous) {
        if (
          previous.subscriptionId !== charge.subscriptionId ||
          previous.providerPaymentId !== charge.providerPaymentId ||
          previous.providerInvoiceId !== charge.providerInvoiceId
        )
          throw new PremiumProcessingError('PAYMENT_IDENTITY_MISMATCH');
        if (
          previous.amountMinor !== charge.amountMinor ||
          previous.currency !== charge.currency ||
          previous.approvedAt.getTime() !== charge.approvedAt.getTime()
        )
          throw new PremiumProcessingError('PAYMENT_TERMS_MISMATCH');
        const period = await tx.premiumPeriod.findUnique({ where: { paymentId: previous.id } });
        if (
          period &&
          (period.startsAt.getTime() !== charge.startsAt.getTime() ||
            period.endsAt.getTime() !== charge.endsAt.getTime())
        )
          throw new PremiumProcessingError('PAYMENT_PERIOD_MISMATCH');
        if (!period)
          await tx.premiumPeriod.create({
            data: { paymentId: previous.id, startsAt: charge.startsAt, endsAt: charge.endsAt },
          });
        return { payment: previous, accredited: !period };
      }
      const payment = await tx.premiumPayment.create({
        data: {
          subscriptionId: charge.subscriptionId,
          providerPaymentId: charge.providerPaymentId,
          providerInvoiceId: charge.providerInvoiceId,
          amountMinor: charge.amountMinor,
          currency: charge.currency,
          approvedAt: charge.approvedAt,
          period: { create: { startsAt: charge.startsAt, endsAt: charge.endsAt } },
        },
      });
      // ACTIVE means a paid contract, not perpetual entitlement. Actual access
      // always checks dated periods; an offline worker cannot extend benefits.
      await tx.premiumSubscription.update({
        where: { id: charge.subscriptionId },
        data: {
          status:
            subscription.status === 'CANCELED' || subscription.providerStatus === 'cancelled'
              ? 'CANCELED'
              : 'ACTIVE',
          lastErrorCode: null,
        },
      });
      return { payment, accredited: true };
    });
    if (result.accredited) notificationAccredited();
    return result.payment;
  }

  async benefits(userId: string, now = new Date()) {
    const periods = await this.db.premiumPeriod.findMany({
      where: { endsAt: { gt: now }, payment: { subscription: { userId } } },
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
      select: { startsAt: true, endsAt: true },
    });
    return currentCoverage(periods, now);
  }

  /** One PostgreSQL read for the whole batch; never resolve each user separately. */
  async badges(userIds: string[], now = new Date()) {
    const periods = await this.db.premiumPeriod.findMany({
      where: { endsAt: { gt: now }, payment: { subscription: { userId: { in: userIds } } } },
      select: {
        startsAt: true,
        endsAt: true,
        payment: { select: { subscription: { select: { userId: true } } } },
      },
    });
    const grouped = new Map<string, { startsAt: Date; endsAt: Date }[]>();
    for (const period of periods) {
      const id = period.payment.subscription.userId.toLowerCase();
      const rows = grouped.get(id) ?? [];
      rows.push(period);
      grouped.set(id, rows);
    }
    return userIds.map((userId) => ({
      userId,
      premium: currentCoverage(grouped.get(userId.toLowerCase()) ?? [], now).active,
    }));
  }
}
