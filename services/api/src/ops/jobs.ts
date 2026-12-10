import type { AppContext } from '../context.js';
import { MaintenanceScheduler } from '../contributions/scheduler.js';
import { IntervalJob } from '../maintenance.js';
import { fromRoot } from '../paths.js';
import { runBackup, restoreDrill, type BackupSettings } from './backup.js';
import type { AlertKind } from './alerts.js';
import { OpsMonitor } from './monitor.js';
import { generateDueReports } from './reports.js';

type Log = (msg: string, extra?: Record<string, unknown>) => void;

export interface Startable {
  start(): void;
  stop(): void;
}

/**
 * A retention job's result goes to the retention log (the logged deletion report); a failure goes
 * there too and raises an alert.
 */
function retentionHooks<R>(ctx: AppContext, job: string, failureAlert: AlertKind) {
  return {
    onResult: async (r: R) => {
      await ctx.ops.logRetention({ job, ran_at: ctx.now().toISOString(), ok: true, report: r as unknown as Record<string, unknown>, error: null });
    },
    onFailure: async (error: string) => {
      await ctx.ops.logRetention({ job, ran_at: ctx.now().toISOString(), ok: false, report: {}, error }).catch(() => undefined);
      await ctx.alerts.raise({ kind: failureAlert, key: job, summary: `The ${job} maintenance job failed: ${error}. Its deletions did not run this interval.`, details: { job, error } });
    },
  };
}

export function backupSettings(ctx: AppContext): BackupSettings {
  const b = ctx.config.ops.backups;
  return { dir: b.dir.startsWith('/') ? b.dir : fromRoot(b.dir), retentionDays: b.retentionDays, pgBinDir: b.pgBinDir, excludeTableData: b.excludeTableData };
}

/** One backup (+ restore drill when configured), recorded in backup_runs; a failure alerts. */
export async function backupOnce(ctx: AppContext): Promise<{ ok: boolean; file: string | null; error: string | null }> {
  const url = ctx.env.DATABASE_URL;
  if (!url) return { ok: false, file: null, error: 'no DATABASE_URL' };
  const settings = backupSettings(ctx);
  const started = ctx.now();
  try {
    const r = await runBackup({ databaseUrl: url, environment: ctx.config.environment, settings, now: started });
    await ctx.ops.logBackup({
      kind: 'BACKUP',
      started_at: started.toISOString(),
      finished_at: new Date().toISOString(),
      ok: true,
      file: r.manifest.file,
      bytes: r.manifest.bytes,
      sha256: r.manifest.sha256,
      details: { tables: r.manifest.tables, excluded_table_data: r.manifest.excluded_table_data, schema_version: r.manifest.schema_version, pruned: r.pruned },
      error: null,
    });
    if (ctx.config.ops.backups.restoreDrillAfterBackup) {
      const drillStarted = new Date();
      const d = await restoreDrill({ databaseUrl: url, dumpFile: r.file, settings, now: drillStarted });
      await ctx.ops.logBackup({ kind: 'RESTORE_DRILL', started_at: drillStarted.toISOString(), finished_at: new Date().toISOString(), ok: d.ok, file: d.file, bytes: null, sha256: null, details: { ...d }, error: d.ok ? null : d.problems.join('; ') });
      if (!d.ok) throw new Error(`restore drill of ${d.file} failed: ${d.problems.join('; ')}`);
    }
    return { ok: true, file: r.file, error: null };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await ctx.ops.logBackup({ kind: 'BACKUP', started_at: started.toISOString(), finished_at: new Date().toISOString(), ok: false, file: null, bytes: null, sha256: null, details: {}, error }).catch(() => undefined);
    await ctx.alerts.raise({ kind: 'BACKUP_FAILURE', key: 'daily', summary: `Database backup failed: ${error}`, details: { error } });
    return { ok: false, file: null, error };
  }
}

/** Everything the worker runs besides the traffic poller (Phase 10–13). Each runs on one replica per interval. */
export function workerJobs(ctx: AppContext, log: Log): Startable[] {
  const now = () => new Date();
  const jobs: Startable[] = [];
  const contributions = retentionHooks(ctx, 'contributions', 'RETENTION_FAILURE');
  jobs.push(new MaintenanceScheduler({ contributions: ctx.contributions, cache: ctx.cache, intervalSeconds: ctx.config.contributions.maintenanceIntervalSeconds, now, log, ...contributions }));
  // Phase 11: expire overdue port-tracking sessions (→ anonymous waits) and purge raw trip data past retention.
  jobs.push(
    new IntervalJob({ name: 'ports', run: () => ctx.ports.maintenance(), summary: (r) => ({ ...r }), cache: ctx.cache, intervalSeconds: ctx.config.ports.maintenanceIntervalSeconds, now, log, ...retentionHooks(ctx, 'ports', 'PORT_PIPELINE_FAILURE') }),
  );
  // Phase 12: delete pseudonymous driver-activity rows past metrics.activityRetentionDays.
  jobs.push(
    new IntervalJob({ name: 'metrics', run: () => ctx.metrics.maintenance(), summary: (r) => ({ ...r }), cache: ctx.cache, intervalSeconds: ctx.config.metrics.maintenanceIntervalSeconds, now, log, ...retentionHooks(ctx, 'metrics', 'RETENTION_FAILURE') }),
  );
  // Phase 13: the ops sweep (feeds, camera sources, moderation backlog, budget).
  const monitor = new OpsMonitor({ config: ctx.config, traffic: ctx.traffic, cameras: ctx.cameras, contributions: ctx.contributions, meter: ctx.meter, alerts: ctx.alerts, now });
  jobs.push(
    new IntervalJob({
      name: 'ops-monitor',
      run: () => monitor.sweep(),
      summary: (r) => ({ feeds: r.feeds, moderation_overdue: r.moderation.overdue, budget_fraction: r.budget.totalFraction, degradation: r.budget.degradation }),
      cache: ctx.cache,
      intervalSeconds: ctx.config.ops.alerts.checkIntervalSeconds,
      now,
      log,
    }),
  );
  // Phase 13: yesterday's ops summary and last week's cost report, once each.
  jobs.push(
    new IntervalJob({
      name: 'ops-reports',
      run: () => generateDueReports({ config: ctx.config, meter: ctx.meter, metrics: ctx.metrics, validations: ctx.validations, traffic: ctx.traffic, cameras: ctx.cameras, ops: ctx.ops, alerts: ctx.alerts, now }),
      summary: (r) => ({ generated: r.map((x) => `${x.kind}:${x.period_start}`) }),
      cache: ctx.cache,
      intervalSeconds: ctx.config.ops.reports.checkIntervalSeconds,
      now,
      log,
      onFailure: async (error) => void (await ctx.alerts.raise({ kind: 'REPORT_FAILURE', key: 'reports', summary: `Report generation failed: ${error}`, details: { error } })),
    }),
  );
  // Phase 13: daily database backup (30-day retention), restore-drilled when configured.
  if (ctx.config.ops.backups.enabled) {
    jobs.push(
      new IntervalJob({
        name: 'backup',
        run: async () => {
          const r = await backupOnce(ctx);
          if (!r.ok) throw new Error(r.error ?? 'backup failed');
          return r;
        },
        summary: (r) => ({ file: r.file }),
        cache: ctx.cache,
        intervalSeconds: ctx.config.ops.backups.intervalSeconds,
        now,
        log,
      }),
    );
  }
  return jobs;
}
