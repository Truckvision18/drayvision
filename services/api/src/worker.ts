import { createContext } from './bootstrap.js';
import { pgToolVersions } from './ops/backup.js';
import { workerJobs } from './ops/jobs.js';
import { jsonLogger } from './ops/log.js';
import { contextChecks, Readiness } from './ops/readiness.js';
import { nodeFetcher, TrafficPoller } from './providers/traffic/poller.js';

/**
 * The worker process (pilot / prod): polls every traffic feed — once, for the whole fleet —
 * into the shared cache, and runs the scheduled jobs: contribution maintenance (Phase 10), port
 * maintenance (Phase 11), metrics retention (Phase 12), and from Phase 13 the ops sweep (stale
 * feeds, moderation backlog, budget alerts), the daily / weekly reports and the daily backup.
 * Every retention run's deletion report goes to the retention log. Several replicas are safe:
 * only the lock holder polls, and each job interval runs on one replica.
 *
 * Startup: config and keys (createContext throws on either: the process exits and is restarted),
 * then the database and the rights registry — retried until they pass, alerting meanwhile.
 * The routing engine isn't the worker's concern.
 */
async function main(): Promise<void> {
  const env = process.env;
  const logger = jsonLogger({ service: 'worker', env });
  const ctx = createContext(undefined, env, { log: logger, service: 'worker' });
  const info = (msg: string, extra: Record<string, unknown> = {}) => logger.info(extra, msg);
  const warn = (msg: string, extra: Record<string, unknown> = {}) => logger.warn(extra, msg);

  const notUsed = async () => ({ ok: true, detail: 'not used by the worker' });
  const readiness = new Readiness({ checks: { ...contextChecks(ctx), ROUTING: notUsed, SAFETY: notUsed }, alerter: ctx.alerts, now: () => new Date(), startupGraceSeconds: ctx.config.ops.readiness.startupGraceSeconds });
  for (;;) {
    const r = await readiness.check();
    if (r.ready) break;
    warn('worker startup checks failed; retrying', { failed: r.failed, reason: r.reason });
    await new Promise((res) => setTimeout(res, ctx.config.ops.readiness.checkIntervalSeconds * 1000));
  }
  info('worker startup checks passed');

  // Backups need the PostgreSQL client tools in the image: say so now, not at the first backup.
  const backups = ctx.config.ops.backups;
  if (backups.enabled) {
    try {
      info('backup tools found', await pgToolVersions(backups));
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      await ctx.alerts.raise({ kind: 'BACKUP_FAILURE', key: 'pg-tools', summary: `Backups are enabled but pg_dump / pg_restore can't run in the worker image: ${error}`, details: { error, pgBinDir: backups.pgBinDir } });
    }
  }

  ctx.meter.start(ctx.config.ops.meter.syncIntervalSeconds);
  const poller = new TrafficPoller({ config: ctx.config, cache: ctx.cache, meter: ctx.meter, env: ctx.env, fetcher: nodeFetcher, now: () => new Date(), log: warn });
  poller.start();
  const jobs = workerJobs(ctx, info);
  for (const j of jobs) j.start();

  const stop = async (): Promise<void> => {
    poller.stop();
    for (const j of jobs) j.stop();
    await ctx.meter.close().catch(() => undefined);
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
