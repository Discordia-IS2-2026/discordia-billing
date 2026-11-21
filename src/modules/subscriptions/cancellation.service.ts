import type { Logger } from 'pino';
import type {
  PremiumPaymentProvider,
  RemoteContract,
} from '../../infra/payments/premium-payment-provider.js';
import { HttpError } from '../../http/errors.js';
import { assertContractTerms } from '../premium/premium-contract.js';
import { PremiumProcessingError, processingFailure } from '../premium/premium.errors.js';
import type { PremiumRepository } from '../premium/premium.repository.js';
import { cancellationResponse, renewalStatus } from './cancellation.dto.js';
import {
  cancellationMaxAttempts,
  type CancellationJob,
  type CancellationRepository,
} from './cancellation.repository.js';
import { SubscriptionProviderError } from '../../infra/payments/subscription-provider.js';

export interface CancellationProvider extends Pick<PremiumPaymentProvider, 'getContract'> {
  cancelSubscription(id: string): Promise<void>;
}

export class CancellationService {
  constructor(
    readonly repository: CancellationRepository,
    private readonly provider: CancellationProvider,
    private readonly premium: Pick<PremiumRepository, 'benefits'>,
    private readonly account: { collectorId: string },
    private readonly logger: Logger,
  ) {}

  private async read(job: CancellationJob) {
    const remote = await this.provider.getContract(job.subscription.providerSubscriptionId!);
    assertContractTerms(job.subscription, remote, this.account.collectorId);
    return remote;
  }

  private async confirm(job: CancellationJob, remote: RemoteContract) {
    if (await this.repository.confirm(job, remote, this.account.collectorId))
      this.logger.info(
        { operation: 'premium.cancel', cancellationId: job.id, code: 'CANCELLATION_CONFIRMED' },
        'Premium renewal cancellation confirmed',
      );
  }

  private async defer(job: CancellationJob, error: unknown, mode: 'failed' | 'pending' | 'review') {
    const failure = processingFailure(error);
    const review =
      mode === 'review' || (mode === 'pending' && job.attempts >= cancellationMaxAttempts);
    const failureStatus = ['PAYMENT_TERMS_MISMATCH', 'CANCELLATION_CONFIRMATION_MISMATCH'].includes(
      failure.code,
    )
      ? 409
      : 502;
    await this.repository.finish(
      job,
      failure.code,
      mode,
      failureStatus,
      new Date(),
      'retryAfterMs' in failure ? (failure.retryAfterMs ?? 0) : 0,
    );
    const context = {
      operation: 'premium.cancel',
      cancellationId: job.id,
      ...failure,
      attempt: job.attempts,
      outcome: mode === 'failed' ? 'failed' : review ? 'review_required' : 'pending_verification',
    };
    if (mode === 'failed' || review)
      this.logger.error(context, 'Premium cancellation requires attention');
    else this.logger.warn(context, 'Premium cancellation awaits verification');
  }

  async process(job: CancellationJob): Promise<void> {
    let dispatched = job.mutationDispatched;
    try {
      // Every retry reads first. A timeout never authorizes blindly repeating PUT.
      const before = await this.read(job);
      if (before.status === 'cancelled') {
        await this.confirm(job, before);
        return;
      }
      if (job.status === 'REVIEW_REQUIRED' || job.attempts > cancellationMaxAttempts) {
        await this.defer(
          job,
          new PremiumProcessingError('CANCELLATION_NOT_CONFIRMED', true),
          'review',
        );
        return; // Slow review polling is GET-only; explicit new key can resume PUTs.
      }
      if (!(await this.repository.active(job))) return;
      if (!(await this.repository.dispatch(job)).count) return;
      dispatched = true;
      try {
        await this.provider.cancelSubscription(before.id);
      } catch (error) {
        // Even after a failed mutation response, immediately try to establish
        // what actually happened. Do not create another payment/contract.
        let after: RemoteContract | undefined;
        try {
          after = await this.read(job);
        } catch {
          /* Keep the mutation's uncertainty, not the follow-up GET error. */
        }
        if (after?.status === 'cancelled') {
          await this.confirm(job, after);
          return;
        }
        const failure = processingFailure(error);
        if (
          error instanceof SubscriptionProviderError &&
          error.outcome === 'REJECTED' &&
          !job.mutationDispatched
        )
          await this.defer(job, error, 'failed');
        else
          await this.defer(
            job,
            error,
            failure.retryable ||
              (error instanceof SubscriptionProviderError && error.outcome === 'UNKNOWN')
              ? 'pending'
              : 'review',
          );
        return;
      }
      const after = await this.read(job);
      if (after.status === 'cancelled') {
        await this.confirm(job, after);
        return;
      }
      await this.defer(
        job,
        new PremiumProcessingError('CANCELLATION_NOT_CONFIRMED', true),
        'pending',
      );
    } catch (error) {
      const failure = processingFailure(error);
      // A failed DB confirmation after remote success must remain recoverable.
      await this.defer(
        job,
        error,
        failure.retryable ? 'pending' : dispatched ? 'review' : 'failed',
      );
    }
  }

  async cancel(userId: string, key: string) {
    const reservation = await this.repository.reserve(userId, key);
    if (reservation.acquired) {
      try {
        await this.process(reservation.operation);
      } catch {
        // The intention is already durable even if persistence is now down.
        this.logger.error(
          {
            operation: 'premium.cancel',
            cancellationId: reservation.operation.id,
            code: 'CANCELLATION_STORAGE_PENDING',
          },
          'Cancellation will be recovered after its lease expires',
        );
      }
    }
    const operation = await this.repository.findForUser(reservation.operation.id, userId);
    if (operation.status === 'FAILED')
      throw new HttpError(
        operation.failureStatus ?? 502,
        operation.failureStatus === 409 ? 'Conflict' : 'Bad Gateway',
        operation.lastErrorCode ?? 'CANCELLATION_REJECTED',
        'The cancellation was not confirmed. Check the subscription or provider configuration before retrying with a new key.',
      );
    const coverage = await this.premium.benefits(userId);
    return {
      status: operation.status === 'CONFIRMED' ? 200 : 202,
      body: {
        data: {
          subscriptionId: operation.subscriptionId,
          renewalStatus: renewalStatus(operation.subscription.providerStatus, operation),
          cancellation: cancellationResponse(operation),
          premiumActive: coverage.active,
          validUntil: coverage.validUntil,
        },
      },
    };
  }

  async tick() {
    for (let count = 0; count < 3; count++) {
      const job = await this.repository.claim();
      if (!job) return;
      try {
        await this.process(job);
      } catch {
        this.logger.error(
          {
            operation: 'premium.cancel.reconcile',
            cancellationId: job.id,
            code: 'CANCELLATION_STORAGE_PENDING',
          },
          'Cancellation reconciliation will recover its durable lease',
        );
      }
    }
  }
}
