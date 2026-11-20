import type { Logger } from 'pino';
import { checkoutFailure } from './checkout.service.js';

export class PointCheckoutWorker {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private stopped = true;
  constructor(
    private readonly service: { tick(): Promise<void> },
    private readonly logger: Logger,
    private readonly intervalMs = 10000,
    private readonly operation = 'points.checkout.worker',
  ) {}

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    const schedule = () => {
      this.timer = setTimeout(() => {
        this.running = this.service
          .tick()
          .catch((error: unknown) => {
            this.logger.error(
              { operation: this.operation, ...checkoutFailure(error) },
              'Point worker iteration failed',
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
