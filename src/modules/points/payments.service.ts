import type { Logger } from 'pino';
import type {
  PointPaymentProvider,
  PointPaymentSettings,
} from '../../infra/payments/point-payment-provider.js';
import { checkoutFailure } from './checkout.service.js';
import { PointPaymentFailure, type PointPaymentsRepository } from './payments.repository.js';
import { WalletError } from '../wallet/wallet.errors.js';
import { processNotification } from '../../infra/notification-timing.js';

export const paymentFailure = (error: unknown) =>
  error instanceof PointPaymentFailure
    ? { code: error.code, retryable: error.retryable }
    : error instanceof WalletError
      ? { code: error.code, retryable: false }
      : checkoutFailure(error);
export class PointPaymentsService {
  constructor(
    readonly repository: PointPaymentsRepository,
    private readonly provider: PointPaymentProvider,
    private readonly settings: PointPaymentSettings,
    private readonly logger: Logger,
  ) {}
  async processOrder(orderId: string) {
    const order = await this.provider.getFinancialOrder(orderId);
    if (
      order.id !== orderId ||
      order.collectorId !== this.settings.collectorId ||
      order.applicationId !== this.settings.applicationId
    )
      throw new PointPaymentFailure('POINT_ORDER_IDENTITY_MISMATCH');
    const result = await this.repository.apply(order, this.settings.collectorId);
    if (!result.stale && (result.credited || result.review))
      this.logger.info(
        {
          operation: 'points.payments.verified',
          purchaseId: result.purchaseId,
          followup: result.review ? 'review' : 'closed',
        },
        'Authoritative point verification completed',
      );
    if (result.review)
      this.logger.warn(
        {
          operation: 'points.payments.review',
          purchaseId: result.purchaseId,
          code: result.reviewCode,
        },
        'Point purchase requires manual review',
      );
    return result;
  }
  async reconcile(purchaseId: string) {
    if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(purchaseId))
      throw new PointPaymentFailure('INVALID_POINT_REQUEST');
    const job = await this.repository.claimVerification(purchaseId);
    if (!job) throw new PointPaymentFailure('POINT_VERIFICATION_BUSY_OR_ORDER_UNKNOWN', true);
    return this.verify(job);
  }
  private async verify(
    job: NonNullable<Awaited<ReturnType<PointPaymentsRepository['claimVerification']>>>,
  ) {
    try {
      const result = await this.processOrder(job.verifiedOrderId ?? job.providerOrderId!);
      await this.repository.finishVerification(job);
      return result;
    } catch (error) {
      const failure = paymentFailure(error);
      await this.repository.finishVerification(job, failure);
      this.logger.warn(
        { operation: 'points.payments.verify', purchaseId: job.purchaseId, ...failure },
        'Point payment verification requires retry or review',
      );
      throw error;
    }
  }
  async tick() {
    const stopped = await this.repository.stopOverdueFollowups();
    if (stopped.count)
      this.logger.warn(
        {
          operation: 'points.payments.followup',
          code: 'POINT_FOLLOWUP_REQUIRES_REVIEW',
          count: stopped.count,
        },
        'Unresolved point followups require review',
      );
    for (let i = 0; i < 3; i++) {
      const job = await this.repository.claimNotification();
      if (!job) break;
      try {
        await processNotification(this.logger, 'points', job, () =>
          this.processOrder(job.resourceId),
        );
        await this.repository.finishNotification(job);
      } catch (error) {
        const failure = paymentFailure(error);
        await this.repository.finishNotification(job, failure);
        this.logger.warn(
          { operation: 'points.notification', notificationId: job.id, ...failure },
          'Point notification requires retry or review',
        );
      }
    }
    for (let i = 0; i < 3; i++) {
      const job = await this.repository.claimVerification();
      if (!job) break;
      try {
        await this.verify(job);
      } catch {
        /* durable scheduling already recorded */
      }
    }
  }
}
