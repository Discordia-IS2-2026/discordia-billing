import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import { serializableTransaction } from '../../infra/database/transaction.js';
import type { RemotePointOrder } from '../../infra/payments/point-checkout-provider.js';
import { uniqueRetry } from './points.repository.js';
import { PointsError } from './points.types.js';

export const checkoutLeaseMs = 300000;
export const checkoutMaxAttempts = 8;
export const checkoutBackoff = (attempt: number) =>
  Math.min(900000, 5000 * 2 ** Math.min(attempt, 8)) * (0.75 + Math.random() * 0.25);
export type CheckoutJob = Prisma.PointCheckoutGetPayload<{ include: { purchase: true } }>;
const include = { purchase: true } as const;

export class PointCheckoutRepository {
  constructor(private readonly db: PrismaClient) {}

  find(purchaseId: string) {
    return this.db.pointCheckout.findUnique({ where: { purchaseId }, include });
  }

  reserve(
    userId: string,
    purchaseId: string,
    backUrl: string,
    collectorId: string,
    now = new Date(),
  ) {
    return uniqueRetry(() =>
      serializableTransaction(this.db, async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "PointPurchase" WHERE "id" = ${purchaseId}::uuid FOR UPDATE`;
        const purchase = await tx.pointPurchase.findUnique({ where: { id: purchaseId } });
        if (!purchase || purchase.userId !== userId)
          throw new PointsError('POINT_PURCHASE_NOT_FOUND');
        const previous = await tx.pointCheckout.findUnique({ where: { purchaseId }, include });
        if (previous) return previous;
        if (purchase.status !== 'PENDING_PAYMENT')
          throw new PointsError('POINT_PURCHASE_NOT_PAYABLE');
        if (
          await tx.pointPayment.findFirst({
            where: { purchaseId, status: { in: ['PENDING', 'UNKNOWN', 'APPROVED'] } },
          })
        )
          throw new PointsError('POINT_PURCHASE_NOT_PAYABLE');
        const expirationSeconds = Math.floor((purchase.expiresAt.getTime() - now.getTime()) / 1000);
        if (expirationSeconds < 1) {
          await tx.pointPurchase.update({ where: { id: purchaseId }, data: { status: 'EXPIRED' } });
          return null;
        }
        const payment = await tx.pointPayment.create({
          data: {
            purchaseId,
            attemptKey: 'checkout-pro-orders',
            provider: 'MERCADO_PAGO',
            amountMinor: purchase.amountMinor,
            currency: purchase.currency,
          },
        });
        return tx.pointCheckout.create({
          data: {
            purchaseId,
            paymentId: payment.id,
            backUrl,
            collectorId,
            expirationSeconds,
          },
          include,
        });
      }),
    );
  }

  claim(purchaseId?: string, manual = false, now = new Date()): Promise<CheckoutJob | null> {
    return serializableTransaction(this.db, async (tx) => {
      const token = randomUUID();
      const rows = await tx.$queryRaw<{ id: string }[]>`
        UPDATE "PointCheckout" SET "leaseToken" = ${token}::uuid,
          "leaseUntil" = ${new Date(now.getTime() + checkoutLeaseMs)},
          "attempts" = CASE WHEN ${manual} THEN 1 ELSE "attempts" + 1 END,
          "updatedAt" = ${now}
        WHERE "id" = (SELECT "id" FROM "PointCheckout"
          WHERE ("status" IN ('PREPARED', 'CREATING', 'UNCERTAIN')
            OR (${manual} AND "status" = 'REVIEW_REQUIRED'))
          AND (${manual} OR "nextAttemptAt" <= ${now})
          AND (${purchaseId ?? null}::uuid IS NULL OR "purchaseId" = ${purchaseId ?? null}::uuid)
          AND ("leaseUntil" IS NULL OR "leaseUntil" <= ${now})
          ORDER BY "nextAttemptAt", "id" LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING "id"`;
      return rows[0]
        ? tx.pointCheckout.findUniqueOrThrow({ where: { id: rows[0].id }, include })
        : null;
    });
  }

  async dispatch(job: CheckoutJob, now = new Date()): Promise<CheckoutJob | null> {
    const expirationSeconds = Math.floor((job.purchase.expiresAt.getTime() - now.getTime()) / 1000);
    if (expirationSeconds < 1) {
      await this.finish(job, 'EXPIRED', 'POINT_PURCHASE_EXPIRED', now);
      return null;
    }
    const result = await this.db.pointCheckout.updateMany({
      where: {
        id: job.id,
        leaseToken: job.leaseToken,
        leaseUntil: { gt: now },
        dispatchedAt: null,
      },
      data: { dispatchedAt: now, status: 'CREATING', expirationSeconds },
    });
    return result.count === 1
      ? { ...job, dispatchedAt: now, status: 'CREATING', expirationSeconds }
      : null;
  }

  async confirm(job: CheckoutJob, remote: RemotePointOrder, now = new Date()) {
    return serializableTransaction(this.db, async (tx) => {
      const current = await tx.pointCheckout.findUniqueOrThrow({ where: { id: job.id } });
      const updated = await tx.pointCheckout.updateMany({
        where: { id: job.id, leaseToken: job.leaseToken, leaseUntil: { gt: now } },
        data: {
          status:
            job.purchase.expiresAt <= now || remote.status === 'expired' ? 'EXPIRED' : 'READY',
          providerOrderId: remote.id,
          checkoutUrl: remote.checkoutUrl,
          ...(!current.providerUpdatedAt ? { providerStatus: remote.status } : {}),
          leaseToken: null,
          leaseUntil: null,
          lastErrorCode: null,
        },
      });
      if (updated.count) {
        await tx.pointPayment.updateMany({
          where: { id: job.paymentId, status: { in: ['CREATED', 'UNKNOWN'] } },
          data: { status: 'PENDING' },
        });
        // Creating/finding an order is never proof of an approved payment.
        if (job.purchase.expiresAt <= now || remote.status === 'expired')
          await tx.pointPurchase.updateMany({
            where: { id: job.purchaseId, status: 'PENDING_PAYMENT' },
            data: { status: 'EXPIRED' },
          });
      }
      return updated.count === 1;
    });
  }

  finish(
    job: CheckoutJob,
    status: 'UNCERTAIN' | 'REVIEW_REQUIRED' | 'REJECTED' | 'EXPIRED',
    code: string,
    now = new Date(),
  ) {
    return serializableTransaction(this.db, async (tx) => {
      const result = await tx.pointCheckout.updateMany({
        where: { id: job.id, leaseToken: job.leaseToken, leaseUntil: { gt: now } },
        data: {
          status:
            status === 'UNCERTAIN' && job.attempts >= checkoutMaxAttempts
              ? 'REVIEW_REQUIRED'
              : status,
          lastErrorCode: code,
          leaseToken: null,
          leaseUntil: null,
          nextAttemptAt: new Date(now.getTime() + checkoutBackoff(job.attempts)),
        },
      });
      if (result.count && ['REJECTED', 'EXPIRED'].includes(status)) {
        await tx.pointPurchase.updateMany({
          where: { id: job.purchaseId, status: 'PENDING_PAYMENT' },
          data: { status: status === 'REJECTED' ? 'FAILED' : 'EXPIRED' },
        });
        if (status === 'REJECTED')
          await tx.pointPayment.updateMany({
            where: { id: job.paymentId, status: { in: ['CREATED', 'PENDING', 'UNKNOWN'] } },
            data: { status: 'REJECTED' },
          });
      }
      return result;
    });
  }
}
