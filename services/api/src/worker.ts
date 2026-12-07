import { createContext } from './bootstrap.js';
import { nodeFetcher, TrafficPoller } from './providers/traffic/poller.js';
import { MaintenanceScheduler } from './contributions/scheduler.js';
import { IntervalJob } from './maintenance.js';

/**
 * The worker process (pilot / prod): polls every traffic feed — once, for the whole fleet —
 * into the shared cache, and runs contribution maintenance (Phase 10: driver-verified entrance
 * decay, purge of retained originals) and port maintenance (Phase 11: session expiry, purge of
 * raw trip data past retention) and metrics maintenance (Phase 12: purge pseudonymous activity
 * past retention) once per interval. Several replicas are safe: only the lock
 * holder polls, and each maintenance interval runs on one replica.
 */
async function main(): Promise<void> {
  const ctx = createContext();
  const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ level: 'warn', msg, ...extra, time: new Date().toISOString() }));
  const poller = new TrafficPoller({ config: ctx.config, cache: ctx.cache, meter: ctx.meter, env: ctx.env, fetcher: nodeFetcher, now: () => new Date(), log });
  poller.start();
  const maintenance = new MaintenanceScheduler({
    contributions: ctx.contributions,
    cache: ctx.cache,
    intervalSeconds: ctx.config.contributions.maintenanceIntervalSeconds,
    now: () => new Date(),
    log,
  });
  maintenance.start();
  // Phase 11: expire overdue port-tracking sessions and purge raw individual data past retention.
  const portMaintenance = new IntervalJob({
    name: 'ports',
    run: () => ctx.ports.maintenance(),
    summary: (r) => ({ ...r }),
    cache: ctx.cache,
    intervalSeconds: ctx.config.ports.maintenanceIntervalSeconds,
    now: () => new Date(),
    log,
  });
  portMaintenance.start();
  // Phase 12: delete pseudonymous driver-activity rows past metrics.activityRetentionDays.
  const metricsMaintenance = new IntervalJob({
    name: 'metrics',
    run: () => ctx.metrics.maintenance(),
    summary: (r) => ({ ...r }),
    cache: ctx.cache,
    intervalSeconds: ctx.config.metrics.maintenanceIntervalSeconds,
    now: () => new Date(),
    log,
  });
  metricsMaintenance.start();
  const stop = async (): Promise<void> => {
    poller.stop();
    maintenance.stop();
    portMaintenance.stop();
    metricsMaintenance.stop();
    await Promise.allSettled([ctx.cache.close(), ctx.repo.close()]);
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
