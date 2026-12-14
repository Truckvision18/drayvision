import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireOps } from '../auth.js';
import type { AppContext } from '../context.js';
import { NotFoundError } from '../errors.js';
import { generateDueReports } from '../ops/reports.js';
import { parseBody } from './schemas.js';

/**
 * Phase 13 operations endpoints (ops token outside dev / test; served even while not ready):
 *
 *   GET  /ops/readiness            the startup sequence's last result, step by step
 *   POST /ops/readiness/check      run it now
 *   GET  /ops/budget               spend vs budget, thresholds crossed, degradation ladder, hard stops
 *   GET  /ops/alerts               recent alerts (?limit=, ?min_severity=)
 *   GET  /ops/reports              generated reports (?kind=DAILY_OPS|WEEKLY_COST)
 *   GET  /ops/reports/:kind/:start one report (?format=text for the page itself)
 *   POST /ops/reports/generate     generate whatever is due now
 *   GET  /ops/retention            the deletion reports of the retention jobs (?job=)
 *   GET  /ops/backups              backup runs and restore drills
 */
export function registerOpsRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { config } = ctx;
  const ops = (req: Parameters<typeof requireOps>[0], what: string) => requireOps(req, config, ctx.env, what);

  app.get('/ops/readiness', async (req) => {
    ops(req, 'Readiness details');
    return ctx.readiness.current();
  });

  app.post('/ops/readiness/check', async (req) => {
    ops(req, 'A readiness check');
    return ctx.readiness.check();
  });

  app.get('/ops/budget', async (req) => {
    ops(req, 'The budget');
    await ctx.meter.sync();
    const snap = ctx.meter.snapshot();
    return { budget: snap.budget, month: snap.month, spend_usd: snap.spendUsd, calls: snap.calls, alerts: snap.alerts, sync: snap.sync };
  });

  const alertsQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).optional(), min_severity: z.enum(['CRITICAL', 'HIGH', 'WARNING', 'INFO']).optional() });
  app.get('/ops/alerts', async (req) => {
    ops(req, 'Alerts');
    const q = parseBody(alertsQuery, req.query);
    return { alerts: await ctx.alerts.recent({ limit: q.limit ?? 100, minSeverity: q.min_severity ?? 'INFO' }) };
  });

  const kind = z.enum(['DAILY_OPS', 'WEEKLY_COST']);
  app.get('/ops/reports', async (req) => {
    ops(req, 'Reports');
    const q = parseBody(z.object({ kind: kind.optional(), limit: z.coerce.number().int().min(1).max(200).optional() }), req.query);
    return { reports: await ctx.ops.reports(q.kind ?? null, q.limit ?? 30) };
  });

  app.get<{ Params: { kind: string; start: string } }>('/ops/reports/:kind/:start', async (req, reply) => {
    ops(req, 'Reports');
    const k = parseBody(kind, req.params.kind);
    const start = parseBody(z.iso.date(), req.params.start);
    const r = await ctx.ops.report(k, start);
    if (!r) throw new NotFoundError(`No ${k} report for ${start}`);
    const format = (req.query as { format?: string }).format;
    return format === 'text' ? reply.type('text/plain; charset=utf-8').send(r.text) : r;
  });

  app.post('/ops/reports/generate', async (req) => {
    ops(req, 'Report generation');
    const generated = await generateDueReports({ config, meter: ctx.meter, metrics: ctx.metrics, validations: ctx.validations, traffic: ctx.traffic, cameras: ctx.cameras, ops: ctx.ops, alerts: ctx.alerts, now: () => new Date() });
    return { generated: generated.map((r) => ({ kind: r.kind, period_start: r.period_start, period_end: r.period_end })) };
  });

  app.get('/ops/retention', async (req) => {
    ops(req, 'The retention log');
    const q = parseBody(z.object({ job: z.string().min(1).optional(), limit: z.coerce.number().int().min(1).max(500).optional() }), req.query);
    return { runs: await ctx.ops.retention(q.limit ?? 50, q.job) };
  });

  app.get('/ops/backups', async (req) => {
    ops(req, 'Backup runs');
    return { runs: await ctx.ops.backups(50), settings: { enabled: config.ops.backups.enabled, retention_days: config.ops.backups.retentionDays, excluded_table_data: config.ops.backups.excludeTableData } };
  });
}
