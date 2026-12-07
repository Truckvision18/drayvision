import type { MetricsSummary } from '@drayvision/shared';
import type { FastifyInstance } from 'fastify';
import { requireOps } from '../auth.js';
import type { AppContext } from '../context.js';

/**
 * The metrics pipeline (Phase 12), ops only:
 *   GET  /metrics/summary?month=YYYY-MM   what was measured that month, with definitions,
 *                                         measured_since and the free-model assessment status
 *   POST /metrics/maintenance             purge pseudonymous activity past retention (the worker runs it too)
 */
export function registerMetricsRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { config, metrics } = ctx;

  app.get<{ Querystring: { month?: string } }>('/metrics/summary', async (req): Promise<MetricsSummary> => {
    requireOps(req, config, ctx.env, 'The metrics summary');
    return metrics.summary(req.query.month ?? ctx.now().toISOString().slice(0, 7));
  });

  app.post('/metrics/maintenance', async (req) => {
    requireOps(req, config, ctx.env, 'Metrics maintenance');
    return metrics.maintenance();
  });
}
