import type { Logger } from 'pino';
import { checkoutFailure } from './checkout.service.js';
import { WorkerLoop } from '../../infra/worker-loop.js';

export class PointCheckoutWorker {
  private readonly loop: WorkerLoop;
  constructor(
    private readonly service: { tick(): Promise<void> },
    private readonly logger: Logger,
    private readonly intervalMs = 10000,
    private readonly operation = 'points.checkout.worker',
  ) {
    this.loop = new WorkerLoop(
      () => this.service.tick(),
      (error) =>
        this.logger.error(
          { operation: this.operation, ...checkoutFailure(error) },
          'Point worker iteration failed',
        ),
      this.intervalMs,
    );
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
