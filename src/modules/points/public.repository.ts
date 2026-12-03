import type { PrismaClient, Prisma } from '../../generated/prisma/client.js';
import type { PurchasePage } from './public.dto.js';

// Actor-scoped reads only. Never creates a wallet or runs financial reconciliation.
export class PublicPointsRepository {
  constructor(private readonly db: PrismaClient) {}

  async purchase(userId: string, id: string) {
    return this.db.pointPurchase.findFirst({ where: { id, userId }, include: { checkout: true } });
  }

  async purchases(userId: string, page: PurchasePage, now: Date) {
    // Match the public expiry projection without changing persisted financial state.
    const status: Prisma.PointPurchaseWhereInput =
      page.status === 'PENDING_PAYMENT'
        ? { status: 'PENDING_PAYMENT', expiresAt: { gt: now } }
        : page.status === 'EXPIRED'
          ? { OR: [{ status: 'EXPIRED' }, { status: 'PENDING_PAYMENT', expiresAt: { lte: now } }] }
          : page.status
            ? { status: page.status }
            : {};
    return this.db.pointPurchase.findMany({
      where: {
        userId,
        AND: [
          status,
          ...(page.before
            ? [
                {
                  OR: [
                    { createdAt: { lt: page.before.createdAt } },
                    { createdAt: page.before.createdAt, id: { lt: page.before.id } },
                  ],
                },
              ]
            : []),
        ],
      },
      include: { checkout: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: page.limit + 1,
    });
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
