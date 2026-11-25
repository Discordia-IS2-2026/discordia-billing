import { createHash, randomUUID } from 'node:crypto';
import type { PrismaClient, PointOrderNotification } from '../../generated/prisma/client.js';
import { serializableTransaction } from '../../infra/database/transaction.js';
import type { FinancialPointOrder } from '../../infra/payments/point-payment-provider.js';
import { WalletRepository } from '../wallet/wallet.repository.js';
import { WalletError } from '../wallet/wallet.errors.js';
import { uniqueRetry } from './points.repository.js';
import { checkoutBackoff } from './checkout.repository.js';
import { notificationAccredited } from '../../infra/notification-timing.js';

export class PointPaymentFailure extends Error {
  constructor(
    readonly code: string,
    readonly retryable = false,
  ) {
    super(code);
  }
}
export const financialHash = (order: FinancialPointOrder) =>
  createHash('sha256')
    .update(
      JSON.stringify({
        status: order.status,
        detail: order.statusDetail,
        amount: String(order.amountMinor),
        paid: String(order.paidMinor),
        currency: order.currency,
        adjustments: order.hasAdjustments,
        payments: [...order.payments]
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .map((p) => [p.id, String(p.amountMinor), String(p.paidMinor), p.status, p.statusDetail]),
      }),
    )
    .digest('hex');

export class PointPaymentsRepository {
  constructor(
    private readonly db: PrismaClient,
    private readonly wallet: Pick<WalletRepository, 'applyInTransaction'> = new WalletRepository(
      db,
    ),
  ) {}
  find(purchaseId: string) {
    return this.db.pointCheckout.findUnique({ where: { purchaseId }, include: { purchase: true } });
  }

  // Called only with a freshly fetched, adapter-validated provider resource.
  async apply(order: FinancialPointOrder, collectorId: string, now = new Date()) {
    const result = await uniqueRetry(() =>
      serializableTransaction(this.db, async (tx) => {
        await tx.$queryRaw`SELECT id FROM "PointPurchase" WHERE id=${order.externalReference}::uuid FOR UPDATE`;
        const purchase = await tx.pointPurchase.findUnique({
          where: { id: order.externalReference },
        });
        const checkout = await tx.pointCheckout.findUnique({
          where: { purchaseId: order.externalReference },
        });
        if (!purchase || !checkout?.dispatchedAt)
          throw new PointPaymentFailure('POINT_ORDER_UNMATCHED', true);
        if (
          checkout.collectorId !== collectorId ||
          order.collectorId !== collectorId ||
          order.amountMinor !== purchase.amountMinor ||
          order.currency !== purchase.currency ||
          order.createdAt.getTime() < purchase.createdAt.getTime() - 60000 ||
          order.createdAt.getTime() > now.getTime() + 60000 ||
          order.updatedAt < order.createdAt ||
          order.updatedAt.getTime() > now.getTime() + 60000
        )
          throw new PointPaymentFailure('POINT_ORDER_TERMS_MISMATCH');
        const otherOrder = [checkout.providerOrderId, checkout.verifiedOrderId].some(
          (id) => id && id !== order.id,
        );
        const hash = financialHash(order);
        // Older reads cannot restore pending states or manufacture additional credits.
        if (
          !otherOrder &&
          checkout.providerUpdatedAt &&
          order.updatedAt < checkout.providerUpdatedAt
        )
          return {
            purchaseId: purchase.id,
            stale: true,
            credited: !!purchase.creditedAt,
            newlyCredited: false,
            review: purchase.paymentReviewRequired,
            reviewCode: purchase.paymentReviewCode,
          };
        const conflictingSnapshot =
          !otherOrder &&
          checkout.providerUpdatedAt?.getTime() === order.updatedAt.getTime() &&
          checkout.paymentSnapshotHash !== hash;
        const approved = order.payments.filter(
          (p) =>
            p.status === 'processed' &&
            p.statusDetail === 'accredited' &&
            p.paidMinor === p.amountMinor &&
            p.amountMinor > 0n,
        );
        for (const payment of approved) {
          const previous = await tx.pointCharge.findUnique({
            where: { providerPaymentId: payment.id },
          });
          if (previous) {
            if (
              previous.purchaseId !== purchase.id ||
              previous.providerOrderId !== order.id ||
              previous.amountMinor !== payment.amountMinor ||
              previous.currency !== order.currency
            )
              throw new PointPaymentFailure('POINT_PAYMENT_ID_CONFLICT');
          } else
            await tx.pointCharge.create({
              data: {
                purchaseId: purchase.id,
                providerPaymentId: payment.id,
                providerOrderId: order.id,
                amountMinor: payment.amountMinor,
                currency: order.currency,
                providerUpdatedAt: order.updatedAt,
              },
            });
          // Attempts retain the exact commercial snapshot. Non-matching amounts remain
          // recorded as immutable charges and are routed to review, never coerced.
          if (payment.amountMinor === purchase.amountMinor) {
            const attempt = await tx.pointPayment.findUnique({ where: { id: checkout.paymentId } });
            if (attempt && (!attempt.providerPaymentId || attempt.providerPaymentId === payment.id))
              await tx.pointPayment.update({
                where: { id: attempt.id },
                data: {
                  providerPaymentId: payment.id,
                  status: 'APPROVED',
                  verifiedAt: attempt.verifiedAt ?? now,
                  providerUpdatedAt: order.updatedAt,
                },
              });
            else
              await tx.pointPayment.upsert({
                where: {
                  provider_providerPaymentId: {
                    provider: 'MERCADO_PAGO',
                    providerPaymentId: payment.id,
                  },
                },
                update: {},
                create: {
                  purchaseId: purchase.id,
                  attemptKey: `mp:${createHash('sha256').update(payment.id).digest('hex')}`,
                  provider: 'MERCADO_PAGO',
                  providerPaymentId: payment.id,
                  amountMinor: payment.amountMinor,
                  currency: order.currency,
                  status: 'APPROVED',
                  verifiedAt: now,
                  providerUpdatedAt: order.updatedAt,
                },
              });
          }
        }
        const charges = await tx.pointCharge.findMany({ where: { purchaseId: purchase.id } });
        const total = approved.reduce((sum, p) => sum + p.paidMinor, 0n);
        const paid = order.status === 'processed' && order.statusDetail === 'accredited';
        let reviewCode = otherOrder
          ? 'POINT_MULTIPLE_ORDERS'
          : conflictingSnapshot
            ? 'POINT_CONFLICTING_SNAPSHOT'
            : order.hasAdjustments
              ? 'POINT_ADJUSTMENT_REQUIRES_REVIEW'
              : charges.length > 1
                ? 'POINT_MULTIPLE_APPROVED_PAYMENTS'
                : (approved.length > 0 &&
                      (total !== order.paidMinor || total !== purchase.amountMinor)) ||
                    (paid && (approved.length !== 1 || total !== purchase.amountMinor))
                  ? 'POINT_PAYMENT_AMOUNT_MISMATCH'
                  : null;
        let entryId = purchase.creditedLedgerEntryId;
        if (
          paid &&
          approved.length === 1 &&
          !reviewCode &&
          !purchase.paymentReviewRequired &&
          !entryId
        ) {
          try {
            const credit = await this.wallet.applyInTransaction(tx, {
              userId: purchase.userId,
              type: 'POINT_PURCHASE',
              delta: purchase.points,
              originType: 'point.purchase',
              originId: purchase.id,
            });
            entryId = credit.entry.id;
          } catch (error) {
            // Domain validation happens before INSERT; SQL errors must roll back the
            // complete transaction, never be swallowed inside an aborted transaction.
            if (!(error instanceof WalletError)) throw error;
            reviewCode = error.code;
          }
        }
        await tx.pointPurchase.update({
          where: { id: purchase.id },
          data: {
            ...(entryId
              ? {
                  creditedLedgerEntryId: entryId,
                  creditedAt: purchase.creditedAt ?? now,
                  status: 'PAYMENT_CONFIRMED' as const,
                }
              : {}),
            ...(reviewCode ? { paymentReviewRequired: true, paymentReviewCode: reviewCode } : {}),
          },
        });
        if (!otherOrder && !conflictingSnapshot)
          await tx.pointCheckout.update({
            where: { id: checkout.id },
            data: {
              verifiedOrderId: order.id,
              providerStatus: order.status,
              providerUpdatedAt: order.updatedAt,
              paymentSnapshotHash: hash,
            },
          });
        // Fresh, identity/terms-checked evidence fences ALL previous verifier completions.
        // A successful webhook can heal an obsolete parser/network block, but never
        // erase financial review or a newer provider watermark (handled above).
        const review = purchase.paymentReviewRequired || !!reviewCode;
        await tx.pointCheckout.update({
          where: { id: checkout.id },
          data: {
            verifyToken: null,
            verifyUntil: null,
            verifyAttempts: 0,
            verifyBlocked: review,
            verifyErrorCode: review ? (reviewCode ?? purchase.paymentReviewCode) : null,
            verificationClosedAt: entryId && !review ? now : null,
            nextVerifyAt: new Date(now.getTime() + (purchase.expiresAt <= now ? 21600000 : 900000)),
          },
        });
        return {
          purchaseId: purchase.id,
          stale: false,
          credited: !!entryId,
          newlyCredited: !purchase.creditedLedgerEntryId && !!entryId,
          review: purchase.paymentReviewRequired || !!reviewCode,
          reviewCode: reviewCode ?? purchase.paymentReviewCode,
        };
      }),
    );
    const { newlyCredited, ...outcome } = result;
    if (newlyCredited) notificationAccredited();
    return outcome;
  }

  async receive(resourceId: string, now = new Date()) {
    const rows = await this.db.$queryRaw<PointOrderNotification[]>`
      INSERT INTO "PointOrderNotification" (id, "resourceId", "firstReceivedAt", "lastReceivedAt", "nextAttemptAt")
      VALUES (${randomUUID()}::uuid, ${resourceId}, ${now}, ${now}, ${now})
      ON CONFLICT ("resourceId") DO UPDATE SET
        "requestedGeneration" = "PointOrderNotification"."requestedGeneration" + 1,
        "lastReceivedAt" = ${now},
        "nextAttemptAt" = CASE WHEN "PointOrderNotification"."requestedGeneration" <= "PointOrderNotification"."processedGeneration"
          THEN ${now} ELSE "PointOrderNotification"."nextAttemptAt" END
      RETURNING *`;
    return rows[0]!;
  }
  claimNotification(now = new Date()) {
    return serializableTransaction(this.db, async (tx) => {
      const token = randomUUID();
      const rows = await tx.$queryRaw<
        { id: string }[]
      >`UPDATE "PointOrderNotification" SET "leaseToken"=${token}::uuid,"leaseUntil"=${new Date(now.getTime() + 300000)},attempts=attempts+1
        WHERE id=(SELECT id FROM "PointOrderNotification" WHERE "requestedGeneration">GREATEST("processedGeneration","blockedGeneration") AND "nextAttemptAt"<=${now} AND ("leaseUntil" IS NULL OR "leaseUntil"<=${now}) ORDER BY "nextAttemptAt",id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id`;
      return rows[0]
        ? tx.pointOrderNotification.findUniqueOrThrow({ where: { id: rows[0].id } })
        : null;
    });
  }
  finishNotification(
    job: NonNullable<Awaited<ReturnType<PointPaymentsRepository['claimNotification']>>>,
    failure?: { code: string; retryable: boolean },
    now = new Date(),
  ) {
    return this.db.pointOrderNotification.updateMany({
      where: { id: job.id, leaseToken: job.leaseToken, leaseUntil: { gt: now } },
      data: {
        leaseToken: null,
        leaseUntil: null,
        nextAttemptAt: new Date(now.getTime() + (failure ? checkoutBackoff(job.attempts) : 0)),
        lastErrorCode: failure?.code ?? null,
        ...(!failure
          ? { processedGeneration: job.requestedGeneration, attempts: 0 }
          : !failure.retryable || job.attempts >= 8
            ? { blockedGeneration: job.requestedGeneration, attempts: 0 }
            : {}),
      },
    });
  }
  claimVerification(purchaseId?: string, now = new Date()) {
    return serializableTransaction(this.db, async (tx) => {
      const token = randomUUID();
      const rows = await tx.$queryRaw<
        { id: string }[]
      >`UPDATE "PointCheckout" SET "verifyToken"=${token}::uuid,"verifyUntil"=${new Date(now.getTime() + 300000)},"verifyAttempts"=CASE WHEN ${!!purchaseId} THEN 1 ELSE "verifyAttempts"+1 END
        WHERE id=(SELECT id FROM "PointCheckout" WHERE ("providerOrderId" IS NOT NULL OR "verifiedOrderId" IS NOT NULL)
        AND (${purchaseId ?? null}::uuid IS NULL OR "purchaseId"=${purchaseId ?? null}::uuid)
        AND (${!!purchaseId} OR (NOT "verifyBlocked" AND "verificationClosedAt" IS NULL AND "nextVerifyAt"<=${now})) AND ("verifyUntil" IS NULL OR "verifyUntil"<=${now})
        ORDER BY "nextVerifyAt",id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id`;
      return rows[0] ? tx.pointCheckout.findUniqueOrThrow({ where: { id: rows[0].id } }) : null;
    });
  }
  // Seven-day late-payment window after local expiry; unresolved work is retained
  // for operator review, never silently treated as unpaid or used to reverse credit.
  async stopOverdueFollowups(now = new Date()) {
    return this.db.pointCheckout.updateMany({
      where: {
        verificationClosedAt: null,
        verifyBlocked: false,
        OR: [{ verifyUntil: null }, { verifyUntil: { lte: now } }],
        purchase: { creditedAt: null, expiresAt: { lt: new Date(now.getTime() - 7 * 86400000) } },
      },
      data: {
        verifyBlocked: true,
        verifyErrorCode: 'POINT_FOLLOWUP_REQUIRES_REVIEW',
        verifyToken: null,
        verifyUntil: null,
      },
    });
  }
  finishVerification(
    job: NonNullable<Awaited<ReturnType<PointPaymentsRepository['claimVerification']>>>,
    failure?: { code: string; retryable: boolean },
    now = new Date(),
  ) {
    return this.db.pointCheckout.updateMany({
      where: { id: job.id, verifyToken: job.verifyToken, verifyUntil: { gt: now } },
      data: {
        verifyToken: null,
        verifyUntil: null,
        verifyBlocked: !!failure && (!failure.retryable || job.verifyAttempts >= 8),
        verifyErrorCode: failure?.code ?? null,
        verifyAttempts: failure ? job.verifyAttempts : 0,
        nextVerifyAt: new Date(
          now.getTime() + (failure ? checkoutBackoff(job.verifyAttempts) : 900000),
        ),
      },
    });
  }
}
