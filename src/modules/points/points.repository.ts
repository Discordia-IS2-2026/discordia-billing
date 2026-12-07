import type { PrismaClient } from '../../generated/prisma/client.js';
import { serializableTransaction } from '../../infra/database/transaction.js';
import {
  PointsError,
  type PointsStore,
  type StartPointPayment,
  type StartPointPurchase,
} from './points.types.js';

// Unique-key races are retried only after rollback. External calls must never enter this path.
export async function uniqueRetry<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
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

export class PointsRepository implements PointsStore {
  constructor(
    private readonly db: PrismaClient,
    private readonly intentTtlMinutes = 30,
  ) {
    if (!Number.isInteger(intentTtlMinutes) || intentTtlMinutes < 1 || intentTtlMinutes > 120)
      throw new PointsError('INVALID_POINT_REQUEST');
  }

  listPackages() {
    return this.db.pointPackage.findMany({
      where: { enabled: true, code: { not: 'points-example-100' } },
      orderBy: [{ code: 'asc' }, { id: 'asc' }],
    });
  }

  reservePurchase(input: StartPointPurchase) {
    return uniqueRetry(() =>
      serializableTransaction(this.db, async (tx) => {
        const { userId, packageId, idempotencyKey } = input;
        const previous = await tx.pointPurchase.findUnique({
          where: { userId_idempotencyKey: { userId, idempotencyKey } },
        });
        if (previous) {
          if (previous.packageId !== packageId) throw new PointsError('IDEMPOTENCY_KEY_REUSED');
          return { created: false, data: previous };
        }
        // Lock the catalog row so edits/disabling serialize with snapshot capture.
        await tx.$queryRaw`SELECT "id" FROM "PointPackage" WHERE "id" = ${packageId}::uuid FOR SHARE`;
        const pack = await tx.pointPackage.findUnique({ where: { id: packageId } });
        if (!pack?.enabled) throw new PointsError('POINT_PACKAGE_NOT_FOUND');
        const purchase = await tx.pointPurchase.create({
          data: {
            userId,
            packageId,
            idempotencyKey,
            packageCode: pack.code,
            packageName: pack.name,
            points: pack.points,
            amountMinor: pack.amountMinor,
            currency: pack.currency,
            expiresAt: new Date(Date.now() + this.intentTtlMinutes * 60000),
          },
        });
        return { created: true, data: purchase };
      }),
    );
  }

  reservePayment(input: StartPointPayment) {
    return uniqueRetry(() =>
      serializableTransaction(this.db, async (tx) => {
        const { purchaseId, attemptKey, provider } = input;
        const previous = await tx.pointPayment.findUnique({
          where: { purchaseId_attemptKey: { purchaseId, attemptKey } },
        });
        if (previous) {
          if (previous.provider !== provider) throw new PointsError('IDEMPOTENCY_KEY_REUSED');
          return { created: false, data: previous };
        }
        await tx.$queryRaw`SELECT "id" FROM "PointPurchase" WHERE "id" = ${purchaseId}::uuid FOR UPDATE`;
        const purchase = await tx.pointPurchase.findUnique({ where: { id: purchaseId } });
        if (!purchase) throw new PointsError('POINT_PURCHASE_NOT_FOUND');
        if (purchase.status !== 'PENDING_PAYMENT')
          throw new PointsError('POINT_PURCHASE_NOT_PAYABLE');
        if (purchase.expiresAt <= new Date()) throw new PointsError('POINT_PURCHASE_EXPIRED');
        const payment = await tx.pointPayment.create({
          data: {
            purchaseId,
            attemptKey,
            provider,
            amountMinor: purchase.amountMinor,
            currency: purchase.currency,
          },
        });
        return { created: true, data: payment };
      }),
    );
  }
}
