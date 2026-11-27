import { createHash, randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import { serializableTransaction } from '../../infra/database/transaction.js';
import { IdempotencyRepository } from '../idempotency/idempotency.repository.js';
import { WalletRepository } from '../wallet/wallet.repository.js';
import { WalletService } from '../wallet/wallet.service.js';
import { WalletError } from '../wallet/wallet.errors.js';
import { HttpError } from '../../http/errors.js';
import type { AdjustmentInput } from './staff-points.dto.js';

export interface AdjustmentResult {
  status: number;
  body: Prisma.InputJsonObject;
  replayed: boolean;
}
const operation = 'staff.points.compensation.v1';
export class StaffPointsRepository {
  constructor(
    private readonly db: PrismaClient,
    private readonly wallet = new WalletService(new WalletRepository(db)),
  ) {}
  async walletSnapshot(userId: string) {
    return this.db.wallet.findUnique({ where: { userId } });
  }
  async movements(userId: string, after: bigint, limit: number) {
    return this.db.ledgerEntry.findMany({
      where: { wallet: { userId }, version: { gt: after } },
      orderBy: { version: 'asc' },
      take: limit + 1,
    });
  }
  async adjust(
    actorId: string,
    userId: string,
    key: string,
    input: AdjustmentInput,
    maxDelta: bigint,
    missing = false,
  ): Promise<AdjustmentResult> {
    const scope = { actorId, operation, key };
    const hash = createHash('sha256')
      .update(JSON.stringify({ userId, delta: String(input.delta), reason: input.reason }))
      .digest('hex');
    const operationId = randomUUID();
    const replay = (record: {
      responseStatus: number;
      responseBody: Prisma.JsonValue;
    }): AdjustmentResult => ({
      status: record.responseStatus,
      body: record.responseBody as Prisma.InputJsonObject,
      replayed: true,
    });
    try {
      return await serializableTransaction(this.db, async (tx) => {
        const idempotency = new IdempotencyRepository(tx);
        const saved = await idempotency.find(scope, hash);
        if (saved) return replay(saved);
        let rejection: HttpError | undefined;
        if (actorId === userId)
          rejection = new HttpError(
            403,
            'Forbidden',
            'SELF_POINT_ADJUSTMENT_FORBIDDEN',
            'Staff cannot adjust their own wallet',
          );
        else if (missing)
          rejection = new HttpError(
            404,
            'Not Found',
            'POINT_ADJUSTMENT_USER_NOT_FOUND',
            'Recipient does not exist',
          );
        else if (input.delta > maxDelta || input.delta < -maxDelta)
          rejection = new HttpError(
            400,
            'Bad Request',
            'POINT_ADJUSTMENT_LIMIT_EXCEEDED',
            'Adjustment exceeds the configured absolute limit',
          );
        let body: Prisma.InputJsonObject = {};
        if (!rejection) {
          // A rejected first debit must not leave even an empty wallet behind.
          await tx.$executeRawUnsafe('SAVEPOINT staff_point_movement');
          try {
            const { entry } = await this.wallet.applyInTransaction(tx, {
              userId,
              type: 'COMPENSATION',
              delta: input.delta,
              reason: input.reason,
              actorId,
              originType: 'staff.compensation',
              originId: operationId,
            });
            body = {
              data: {
                operationId,
                movementId: entry.id,
                userId,
                actorId,
                type: entry.type,
                delta: String(entry.delta),
                reason: entry.reason,
                balanceAfter: String(entry.balanceAfter),
                walletVersionAfter: String(entry.version),
                createdAt: entry.createdAt.toISOString(),
                balanceKind: 'AFTER_MOVEMENT',
              },
            };
          } catch (error) {
            if (
              !(error instanceof WalletError) ||
              !['WALLET_INSUFFICIENT_FUNDS', 'WALLET_BALANCE_OVERFLOW'].includes(error.code)
            )
              throw error;
            await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT staff_point_movement');
            rejection = new HttpError(409, 'Conflict', error.code, error.message);
          }
          await tx.$executeRawUnsafe('RELEASE SAVEPOINT staff_point_movement');
        }
        const status = rejection?.status ?? 201;
        if (rejection)
          body = {
            type: 'about:blank',
            title: rejection.title,
            status,
            code: rejection.code,
            detail: rejection.message,
            operationId,
          };
        await idempotency.complete(scope, hash, { status, body });
        return { status, body, replayed: false };
      });
    } catch (error) {
      // Different requests can race before either idempotency row is visible.
      // Consult only after rollback; no losing movement can survive a P2002.
      if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') {
        const saved = await new IdempotencyRepository(this.db).find(scope, hash);
        if (saved) return replay(saved);
      }
      throw error;
    }
  }
}
