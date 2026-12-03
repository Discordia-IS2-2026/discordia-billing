import { HttpError } from '../../http/errors.js';
import type { PointCheckoutService } from './checkout.service.js';
import { PointsError } from './points.types.js';
import type { PointsService } from './points.service.js';
import type { PublicPointsRepository } from './public.repository.js';
import { purchaseCursor, type PurchasePage } from './public.dto.js';

type Store = Pick<PublicPointsRepository, 'purchase' | 'purchases' | 'wallet' | 'movements'>;
type PurchaseRow = NonNullable<Awaited<ReturnType<Store['purchase']>>>;

export class PublicPointsService {
  constructor(
    private readonly store: Store,
    private readonly points: Pick<PointsService, 'listPackages' | 'startPurchase'>,
    private readonly checkout: Pick<PointCheckoutService, 'start'> | null,
  ) {}

  async packages() {
    return {
      data: (await this.points.listPackages()).map((p) => ({
        id: p.id,
        code: p.code,
        name: p.name,
        points: String(p.points),
        amountMinor: String(p.amountMinor),
        currency: p.currency,
      })),
    };
  }

  async start(userId: string, key: string, input: { packageId: string }) {
    if (!this.checkout)
      throw new HttpError(
        503,
        'Service Unavailable',
        'POINT_CHECKOUT_UNAVAILABLE',
        'Points checkout is not configured',
      );
    const reserved = await this.points.startPurchase({
      userId,
      packageId: input.packageId,
      idempotencyKey: key,
    });
    if (
      reserved.data.status === 'EXPIRED' ||
      (reserved.data.status === 'PENDING_PAYMENT' && reserved.data.expiresAt <= new Date())
    )
      throw new PointsError('POINT_PURCHASE_EXPIRED');
    // A replay is the same intention, never a new order for an expired/fulfilled purchase.
    if (reserved.data.status === 'PENDING_PAYMENT' && !reserved.data.paymentReviewRequired)
      await this.checkout.start(userId, reserved.data.id);
    const body = await this.purchase(userId, reserved.data.id);
    const pending = ['PREPARED', 'CREATING', 'UNCERTAIN'].includes(
      body.data.checkout?.status ?? '',
    );
    return { status: pending ? 202 : reserved.created ? 201 : 200, body };
  }

  async purchase(userId: string, id: string) {
    const p = await this.store.purchase(userId, id);
    if (!p) throw new PointsError('POINT_PURCHASE_NOT_FOUND');
    return { data: this.purchaseData(p, new Date()) };
  }

  async purchases(userId: string, page: PurchasePage) {
    const now = new Date();
    const rows = await this.store.purchases(userId, page, now);
    const result = rows.slice(0, page.limit);
    return {
      data: result.map((p) => ({ ...this.purchaseData(p, now), idempotencyKey: p.idempotencyKey })),
      nextCursor: rows.length > page.limit ? purchaseCursor(result.at(-1)!, page.status) : null,
    };
  }

  private purchaseData(p: PurchaseRow, now: Date) {
    const expired = p.expiresAt <= now;
    const c = p.checkout;
    return {
      id: p.id,
      packageId: p.packageId,
      packageName: p.packageName,
      points: String(p.points),
      amountMinor: String(p.amountMinor),
      currency: p.currency,
      status: expired && p.status === 'PENDING_PAYMENT' ? 'EXPIRED' : p.status,
      createdAt: p.createdAt.toISOString(),
      expiresAt: p.expiresAt.toISOString(),
      creditedAt: p.creditedAt?.toISOString() ?? null,
      reviewRequired: p.paymentReviewRequired || c?.status === 'REVIEW_REQUIRED',
      checkout: c
        ? {
            status: expired && c.status === 'READY' ? 'EXPIRED' : c.status,
            checkoutUrl:
              !expired &&
              !p.paymentReviewRequired &&
              p.status === 'PENDING_PAYMENT' &&
              c.status === 'READY' &&
              c.providerStatus === 'created'
                ? c.checkoutUrl
                : null,
          }
        : null,
    };
  }

  async wallet(userId: string) {
    const row = await this.store.wallet(userId);
    return { data: { balance: String(row?.balance ?? 0n), version: String(row?.version ?? 0n) } };
  }

  async movements(userId: string, after: bigint, limit: number) {
    const rows = await this.store.movements(userId, after, limit);
    const page = rows.slice(0, limit);
    return {
      data: page.map((entry) => ({
        id: entry.id,
        type: entry.type,
        delta: String(entry.delta),
        balanceAfter: String(entry.balanceAfter),
        version: String(entry.version),
        originType: entry.originType,
        originId: entry.originId,
        createdAt: entry.createdAt.toISOString(),
      })),
      nextCursor: rows.length > limit ? String(page.at(-1)!.version) : null,
    };
  }
}
