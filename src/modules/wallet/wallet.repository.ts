import { randomUUID } from 'node:crypto';
import type { LedgerEntry, Prisma, PrismaClient, Wallet } from '../../generated/prisma/client.js';
import { serializableTransaction } from '../../infra/database/transaction.js';
import { WalletError } from './wallet.errors.js';
import { checkBalance, validateMovement } from './wallet.validation.js';
import type {
  MovementResult,
  ValidatedMovement,
  WalletStore,
  WalletMovementInput,
} from './wallet.types.js';

export class WalletRepository implements WalletStore {
  constructor(private readonly db: PrismaClient) {}

  private async lock(tx: Prisma.TransactionClient, userId: string): Promise<Wallet> {
    // Native conflict handling also covers concurrent first access to a user's wallet.
    await tx.$executeRaw`INSERT INTO "Wallet" ("id", "userId")
      VALUES (${randomUUID()}::uuid, ${userId}::uuid) ON CONFLICT ("userId") DO NOTHING`;
    const rows = await tx.$queryRaw<Wallet[]>`SELECT * FROM "Wallet"
      WHERE "userId" = ${userId}::uuid FOR UPDATE`;
    if (!rows[0]) throw new Error('Wallet reservation missing');
    return rows[0];
  }

  getOrCreate(userId: string) {
    return serializableTransaction(this.db, (tx) => this.lock(tx, userId));
  }

  private async replay(
    tx: Pick<Prisma.TransactionClient, 'ledgerEntry'>,
    input: ValidatedMovement,
  ): Promise<MovementResult | null> {
    const saved = await tx.ledgerEntry.findUnique({
      where: {
        type_originType_originId: {
          type: input.type,
          originType: input.originType,
          originId: input.originId,
        },
      },
      include: { wallet: { select: { userId: true } } },
    });
    if (!saved) return null;
    const { wallet, ...entry } = saved;
    if (
      wallet.userId !== input.userId ||
      entry.delta !== input.delta ||
      entry.reason !== input.reason ||
      entry.actorId !== input.actorId
    )
      throw new WalletError(
        'WALLET_MOVEMENT_CONFLICT',
        'Movement origin already used with different data',
      );
    return { entry, replayed: true };
  }

  // Composition port: caller owns the transaction; never opens a nested transaction.
  async applyInTransaction(
    tx: Prisma.TransactionClient,
    movement: WalletMovementInput,
  ): Promise<MovementResult> {
    const input = validateMovement(movement);
    const previous = await this.replay(tx, input);
    if (previous) return previous;
    const wallet = await this.lock(tx, input.userId);
    const balanceAfter = checkBalance(wallet.balance, wallet.version, input.delta);
    // The AFTER INSERT trigger advances the wallet in THIS transaction.
    const entry: LedgerEntry = await tx.ledgerEntry.create({
      data: {
        walletId: wallet.id,
        type: input.type,
        delta: input.delta,
        originType: input.originType,
        originId: input.originId,
        reason: input.reason,
        actorId: input.actorId,
        version: wallet.version + 1n,
        balanceAfter,
      },
    });
    return { entry, replayed: false };
  }

  async apply(input: ValidatedMovement): Promise<MovementResult> {
    try {
      return await serializableTransaction(this.db, (tx) => this.applyInTransaction(tx, input));
    } catch (error) {
      // A global origin race can involve DIFFERENT wallets. Read only after rollback;
      // the losing transaction's wallet creation and trigger effects cannot survive.
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'P2002'
      ) {
        const previous = await this.replay(this.db, input);
        if (previous) return previous;
      }
      throw error;
    }
  }
}
