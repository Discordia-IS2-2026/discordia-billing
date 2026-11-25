/** Advisory local wakeups; PostgreSQL remains the durable queue and claim authority. */
export class WorkerLoop {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private stopped = true;
  private pending = false;

  constructor(
    private readonly tick: () => Promise<void>,
    private readonly onError: (error: unknown) => void,
    private readonly intervalMs: number,
  ) {}

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(this.pending ? 0 : this.intervalMs);
  }

  wake() {
    this.pending = true;
    if (!this.stopped && !this.running) this.schedule(0);
  }

  private schedule(delay: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.pending = false;
      this.running = this.tick()
        .catch(this.onError)
        .finally(() => {
          this.running = undefined;
          if (!this.stopped) this.schedule(this.pending ? 0 : this.intervalMs);
        });
    }, delay);
    this.timer.unref();
  }

  async stop() {
    this.stopped = true;
    this.pending = false;
    clearTimeout(this.timer);
    await this.running;
  }
}
