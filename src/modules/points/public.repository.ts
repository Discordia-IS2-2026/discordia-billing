import type { PrismaClient } from '../../generated/prisma/client.js';

// Actor-scoped reads only. Never creates a wallet or runs financial reconciliation.
export class PublicPointsRepository {
  constructor(private readonly db: PrismaClient) {}

  async purchase(userId: string, id: string) {
    return this.db.pointPurchase.findFirst({ where: { id, userId }, include: { checkout: true } });
  }

  async wallet(userId: string) {
    return this.db.wallet.findUnique({ where: { userId } });
  }

  async movements(userId: string, after: bigint, limit: number) {
    return this.db.ledgerEntry.findMany({
      where: { wallet: { userId }, version: { gt: after } },
      orderBy: { version: 'asc' },
      take: limit + 1,
    });
  }
}
