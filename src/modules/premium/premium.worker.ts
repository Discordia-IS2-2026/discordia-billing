import type { Logger } from 'pino';
import type { PremiumService } from './premium.service.js';
import { WorkerLoop } from '../../infra/worker-loop.js';
import { processNotification } from '../../infra/notification-timing.js';
import {
  maxProcessingAttempts,
  processingFailure,
  processingRetryDelay,
} from './premium.errors.js';

export class PremiumWorker {
  private readonly loop: WorkerLoop;
  constructor(
    private readonly service: PremiumService,
    private readonly logger: Logger,
    private readonly intervalMs = 10000,
    private readonly cancellations?: { tick(): Promise<void> },
  ) {
    this.loop = new WorkerLoop(
      () => this.tick(),
      (error) =>
        this.logger.error(
          { operation: 'premium.worker', ...processingFailure(error) },
          'Premium worker iteration failed',
        ),
      this.intervalMs,
    );
  }

  async tick() {
    await this.cancellations?.tick();
    for (let i = 0; i < 5; i++) {
      const notification = await this.service.repository.claim();
      if (!notification) break;
      try {
        await processNotification(this.logger, 'premium', notification, () =>
          this.service.process(
            notification.topic as
              'payment' | 'subscription_preapproval' | 'subscription_authorized_payment',
            notification.resourceId,
          ),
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
    this.loop.start();
  }

  wake() {
    this.loop.wake();
  }

  async stop() {
    await this.loop.stop();
  }
}
