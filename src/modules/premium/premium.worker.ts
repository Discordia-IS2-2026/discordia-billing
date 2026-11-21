import type { Logger } from 'pino';
import type { PremiumService } from './premium.service.js';
import {
  maxProcessingAttempts,
  processingFailure,
  processingRetryDelay,
} from './premium.errors.js';

export class PremiumWorker {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private stopped = true;
  constructor(
    private readonly service: PremiumService,
    private readonly logger: Logger,
    private readonly intervalMs = 10000,
    private readonly cancellations?: { tick(): Promise<void> },
  ) {}

  async tick() {
    await this.cancellations?.tick();
    for (let i = 0; i < 5; i++) {
      const notification = await this.service.repository.claim();
      if (!notification) break;
      try {
        await this.service.process(
          notification.topic as
            'payment' | 'subscription_preapproval' | 'subscription_authorized_payment',
          notification.resourceId,
        );
        await this.service.repository.finish(notification, null);
      } catch (error) {
        // Never log provider bodies, callback URLs, payer information or tokens.
        const failure = processingFailure(error);
        const blocked = !failure.retryable || notification.attempts >= maxProcessingAttempts;
        const delay = processingRetryDelay(
          notification.attempts,
          'retryAfterMs' in failure ? (failure.retryAfterMs ?? 0) : 0,
        );
        await this.service.repository.finish(
          notification,
          failure.code,
          new Date(),
          blocked,
          delay,
        );
        const context = {
          notificationId: notification.id,
          operation: 'premium.notification',
          ...failure,
          attempt: notification.attempts,
          outcome: blocked ? 'blocked' : 'retry_scheduled',
          retryInMs: blocked ? null : delay,
        };
        if (blocked) this.logger.error(context, 'Premium notification requires intervention');
        else this.logger.warn(context, 'Premium notification will be retried');
      }
    }
    for (let i = 0; i < 3; i++) {
      const claim = await this.service.repository.dueSubscription();
      if (!claim) break;
      try {
        await this.service.reconcile(claim.id, claim);
      } catch (error) {
        const failure = processingFailure(error);
        const blocked = !failure.retryable || claim.attempts >= maxProcessingAttempts;
        const delay = processingRetryDelay(
          claim.attempts,
          'retryAfterMs' in failure ? (failure.retryAfterMs ?? 0) : 0,
        );
        await this.service.repository.reconciliationFailed(
          claim,
          failure.code,
          blocked,
          new Date(),
          delay,
        );
        const context = {
          subscriptionId: claim.id,
          operation: 'premium.reconcile',
          ...failure,
          attempt: claim.attempts,
          outcome: blocked ? 'blocked' : 'retry_scheduled',
          retryInMs: blocked ? null : delay,
        };
        if (blocked) this.logger.error(context, 'Premium reconciliation requires intervention');
        else this.logger.warn(context, 'Premium reconciliation will be retried');
      }
    }
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    const schedule = () => {
      this.timer = setTimeout(() => {
        this.running = this.tick()
          .catch((error: unknown) => {
            this.logger.error(
              { operation: 'premium.worker', ...processingFailure(error) },
              'Premium worker iteration failed',
            );
          })
          .finally(() => {
            this.running = undefined;
            if (!this.stopped) schedule();
          });
      }, this.intervalMs);
      this.timer.unref();
    };
    schedule();
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }
}
