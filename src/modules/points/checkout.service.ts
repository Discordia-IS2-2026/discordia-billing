import type { Logger } from 'pino';
import type {
  PointCheckoutProvider,
  RemotePointOrder,
} from '../../infra/payments/point-checkout-provider.js';
import { SubscriptionProviderError } from '../../infra/payments/subscription-provider.js';
import type { CheckoutJob, PointCheckoutRepository } from './checkout.repository.js';
import { PointsError } from './points.types.js';

export type CheckoutStore = Pick<
  PointCheckoutRepository,
  'find' | 'reserve' | 'claim' | 'dispatch' | 'confirm' | 'finish'
>;
export interface CheckoutSettings {
  backUrl: string;
  collectorId: string;
}

class CheckoutFailure extends Error {
  constructor(
    readonly code: string,
    readonly retryable = false,
  ) {
    super(code);
  }
}

export function checkoutFailure(error: unknown) {
  if (error instanceof SubscriptionProviderError)
    return {
      code: error.code,
      retryable: error.retryable,
      httpStatus: error.httpStatus,
      ...(error.diagnostic ? { diagnostic: error.diagnostic } : {}),
      ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
    };
  if (error instanceof CheckoutFailure) return { code: error.code, retryable: error.retryable };
  return { code: 'POINT_CHECKOUT_INTERNAL_ERROR', retryable: true };
}

const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// Shared read-only validation, also used by the manual sandbox inspector.
export function assertPointOrderTerms(
  job: CheckoutJob,
  remote: RemotePointOrder,
  collectorId: string,
) {
  if (
    remote.externalReference !== job.purchaseId ||
    remote.amountMinor !== job.purchase.amountMinor ||
    remote.currency !== job.purchase.currency ||
    remote.collectorId !== job.collectorId ||
    job.collectorId !== collectorId ||
    remote.expirationSeconds !== job.expirationSeconds ||
    remote.createdAt.getTime() < job.purchase.createdAt.getTime() - 60000 ||
    remote.createdAt.getTime() > Date.now() + 60000
  )
    throw new CheckoutFailure('POINT_ORDER_TERMS_MISMATCH');
}

export class PointCheckoutService {
  constructor(
    readonly repository: CheckoutStore,
    private readonly provider: PointCheckoutProvider,
    private readonly settings: CheckoutSettings,
    private readonly logger: Logger,
  ) {}

  async start(userId: string, purchaseId: string) {
    if (!uuid.test(userId) || !uuid.test(purchaseId))
      throw new PointsError('INVALID_POINT_REQUEST');
    const row = await this.repository.reserve(
      userId.toLowerCase(),
      purchaseId.toLowerCase(),
      this.settings.backUrl,
      this.settings.collectorId,
    );
    if (!row) throw new PointsError('POINT_PURCHASE_EXPIRED');
    const job = await this.repository.claim(row.purchaseId);
    if (job) await this.process(job);
    return this.result(row.purchaseId);
  }

  // Explicit operational recovery, also works after the intent expired. Never sends POST.
  async recover(purchaseId: string) {
    if (!uuid.test(purchaseId)) throw new PointsError('INVALID_POINT_REQUEST');
    const job = await this.repository.claim(purchaseId.toLowerCase(), true);
    if (job) await this.process(job, true);
    return this.result(purchaseId.toLowerCase());
  }

  async tick() {
    for (let i = 0; i < 3; i++) {
      const job = await this.repository.claim();
      if (!job) break;
      await this.process(job);
    }
  }

  private async result(purchaseId: string) {
    const row = await this.repository.find(purchaseId);
    if (!row) throw new PointsError('POINT_PURCHASE_NOT_FOUND');
    const expired = row.purchase.expiresAt <= new Date();
    return {
      purchaseId,
      checkoutId: row.id,
      status: expired && row.status === 'READY' ? 'EXPIRED' : row.status,
      checkoutUrl:
        !expired &&
        !row.purchase.paymentReviewRequired &&
        row.purchase.status === 'PENDING_PAYMENT' &&
        row.status === 'READY' &&
        row.providerStatus === 'created'
          ? row.checkoutUrl
          : null,
      providerOrderId: row.providerOrderId,
      expiresAt: row.purchase.expiresAt,
      lastErrorCode: row.lastErrorCode,
    };
  }

  private async process(job: CheckoutJob, recoveryOnly = false) {
    const wasDispatched = job.dispatchedAt !== null;
    let dispatched = job.dispatchedAt !== null;
    try {
      let remote: RemotePointOrder;
      if (dispatched || recoveryOnly) {
        // Fixed bounded creation window; a lost result is searched even after local expiry.
        const from = new Date(job.purchase.createdAt.getTime() - 60000);
        const to = new Date(Math.min(Date.now(), job.purchase.expiresAt.getTime() + 300000));
        const matches = await this.provider.findOrders(job.purchaseId, from, to);
        if (!matches.length) throw new CheckoutFailure('POINT_ORDER_NOT_FOUND_YET', true);
        if (matches.length !== 1 || !matches[0]) throw new CheckoutFailure('POINT_ORDER_AMBIGUOUS');
        remote = matches[0];
      } else {
        if (job.purchase.expiresAt <= new Date()) {
          await this.repository.finish(job, 'EXPIRED', 'POINT_PURCHASE_EXPIRED');
          return;
        }
        if (job.purchase.currency !== 'ARS')
          throw new CheckoutFailure('POINT_CHECKOUT_UNSUPPORTED_TERMS');
        if (job.collectorId !== this.settings.collectorId)
          throw new CheckoutFailure('POINT_CHECKOUT_SELLER_CHANGED');
        const dispatchedJob = await this.repository.dispatch(job);
        if (!dispatchedJob) return;
        job = dispatchedJob;
        dispatched = true;
        remote = await this.provider.createOrder({
          localPurchaseId: job.purchaseId,
          idempotencyKey: job.id,
          name: job.purchase.packageName,
          amountMinor: job.purchase.amountMinor,
          currency: job.purchase.currency,
          expirationSeconds: job.expirationSeconds,
          backUrl: job.backUrl,
        });
      }
      assertPointOrderTerms(job, remote, this.settings.collectorId);
      await this.repository.confirm(job, remote);
    } catch (error) {
      const failure = checkoutFailure(error);
      const definiteRejection =
        !wasDispatched &&
        !recoveryOnly &&
        error instanceof SubscriptionProviderError &&
        error.outcome === 'REJECTED' &&
        !error.retryable &&
        [400, 401, 403, 404, 422].includes(error.httpStatus ?? 0);
      const status =
        definiteRejection || (!dispatched && !recoveryOnly && !failure.retryable)
          ? 'REJECTED'
          : failure.retryable
            ? 'UNCERTAIN'
            : 'REVIEW_REQUIRED';
      await this.repository.finish(job, status, failure.code);
      this.logger.warn(
        {
          operation: 'points.checkout',
          checkoutId: job.id,
          ...failure,
          outcome: status,
          attempt: job.attempts,
        },
        'Point checkout requires recovery or review',
      );
    }
  }
}
