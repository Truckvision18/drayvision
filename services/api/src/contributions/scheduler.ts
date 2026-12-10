import type { Cache } from '../cache/cache.js';
import { IntervalJob } from '../maintenance.js';
import type { ContributionService, MaintenanceReport } from './service.js';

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
 * maintenanceIntervalSeconds`, across every worker replica (see `IntervalJob`).
 */
export class MaintenanceScheduler {
  private readonly job: IntervalJob<MaintenanceReport>;

  constructor(deps: {
    contributions: ContributionService;
    cache: Cache;
    intervalSeconds: number;
    now: () => Date;
    log: (msg: string, extra?: Record<string, unknown>) => void;
    /** Phase 13: persist the deletion report / alert on failure. */
    onResult?: (r: MaintenanceReport) => Promise<void> | void;
    onFailure?: (error: string) => Promise<void> | void;
  }) {
    this.job = new IntervalJob({
      name: 'contributions',
      run: () => deps.contributions.maintenance(),
      summary: (r) => ({ decayed_entrances: r.decayed_entrances.length, originals_deleted: r.originals_deleted.length }),
      cache: deps.cache,
      intervalSeconds: deps.intervalSeconds,
      now: deps.now,
      log: deps.log,
      ...(deps.onResult ? { onResult: deps.onResult } : {}),
      ...(deps.onFailure ? { onFailure: deps.onFailure } : {}),
    });
  }

  async runOnce(): Promise<MaintenanceRun> {
    const r = await this.job.runOnce();
    if (!r.ran) return { ran: false };
    if (r.error !== undefined) return { ran: true, error: r.error };
    return { ran: true, decayed: r.result!.decayed_entrances.length, originalsDeleted: r.result!.originals_deleted.length };
  }

  start(): void {
    this.job.start();
  }

  stop(): void {
    this.job.stop();
  }
}
