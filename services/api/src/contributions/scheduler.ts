import type { Cache } from '../cache/cache.js';
import type { ContributionService } from './service.js';

export interface MaintenanceRun {
  /** False when another worker already ran this interval's maintenance (this one did nothing). */
  ran: boolean;
  decayed?: number;
  originalsDeleted?: number;
  error?: string;
}

/**
 * Runs `ContributionService.maintenance()` (driver-verified entrance decay, re-validation rounds,
 * purge of retained originals past their deletion date) once per `contributions.
 * maintenanceIntervalSeconds`, across every worker replica: each interval has one slot key in the
 * shared cache and only the replica that sets it runs. A failure is logged and retried next
 * interval; it never stops the worker.
 */
export class MaintenanceScheduler {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly deps: {
      contributions: ContributionService;
      cache: Cache;
      intervalSeconds: number;
      now: () => Date;
      log: (msg: string, extra?: Record<string, unknown>) => void;
    },
  ) {}

  async runOnce(): Promise<MaintenanceRun> {
    const { intervalSeconds, now, cache, contributions, log } = this.deps;
    const slot = Math.floor(now().getTime() / (intervalSeconds * 1000));
    const won = await cache.setIfAbsent(`contributions:maintenance:${slot}`, String(process.pid), intervalSeconds * 2);
    if (!won) return { ran: false };
    try {
      const report = await contributions.maintenance();
      const run = { ran: true, decayed: report.decayed_entrances.length, originalsDeleted: report.originals_deleted.length };
      log('contributions maintenance', { decayed_entrances: run.decayed, originals_deleted: run.originalsDeleted });
      return run;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log('contributions maintenance failed', { error });
      return { ran: true, error };
    }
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
