import type { Cache } from './cache/cache.js';

export interface IntervalJobRun<R> {
  /** False when another worker already ran this interval's job (this one did nothing). */
  ran: boolean;
  result?: R;
  error?: string;
}

/**
 * A maintenance job the worker runs once per `intervalSeconds` across every replica: each interval
 * has one slot key in the shared cache and only the replica that sets it runs the job. A failure
 * is logged and retried next interval; it never stops the worker.
 */
export class IntervalJob<R> {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly deps: {
      /** Slot-key prefix and log name, e.g. "contributions" / "ports". */
      name: string;
      run: () => Promise<R>;
      /** What to log after a successful run. */
      summary: (r: R) => Record<string, unknown>;
      cache: Cache;
      intervalSeconds: number;
      now: () => Date;
      log: (msg: string, extra?: Record<string, unknown>) => void;
      /** Phase 13: after a successful run (e.g. persist the deletion report). Its own failure is only logged. */
      onResult?: (r: R) => Promise<void> | void;
      /** Phase 13: after a failed run (e.g. alert). */
      onFailure?: (error: string) => Promise<void> | void;
    },
  ) {}

  async runOnce(): Promise<IntervalJobRun<R>> {
    const { name, intervalSeconds, now, cache, log } = this.deps;
    const slot = Math.floor(now().getTime() / (intervalSeconds * 1000));
    const won = await cache.setIfAbsent(`${name}:maintenance:${slot}`, String(process.pid), intervalSeconds * 2);
    if (!won) return { ran: false };
    let result: R;
    try {
      result = await this.deps.run();
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log(`${name} maintenance failed`, { error });
      await Promise.resolve(this.deps.onFailure?.(error)).catch((e: unknown) => log(`${name} failure handler failed`, { error: String(e) }));
      return { ran: true, error };
    }
    log(`${name} maintenance`, this.deps.summary(result));
    await Promise.resolve(this.deps.onResult?.(result)).catch((e: unknown) => log(`${name} result handler failed`, { error: String(e) }));
    return { ran: true, result };
  }

  start(): void {
    if (this.timer) return;
    void this.runOnce();
    this.timer = setInterval(() => void this.runOnce(), this.deps.intervalSeconds * 1000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
