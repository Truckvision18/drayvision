import type { HealthResponse } from '@drayvision/shared';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { NotFoundError } from '../errors.js';
import { requireOps } from '../auth.js';
import { RIGHTS_REGISTRY_VERSION } from '../rights/registry.js';
import { registerProfileRoutes } from './profiles.js';
import { registerRoutingRoutes } from './routing.js';
import { registerSafetyRoutes } from './safety.js';
import { registerTrafficRoutes } from './traffic.js';
import { registerCameraRoutes } from './cameras.js';
import { registerTileRoutes } from './tiles.js';
import { registerPreviewRoutes } from './preview.js';
import { registerContributionRoutes } from './contributions.js';
import { registerPortRoutes } from './ports.js';
import { registerSponsoredRoutes } from './sponsored.js';
import { registerMetricsRoutes } from './metrics.js';
import { registerOpsRoutes } from './ops.js';
import { parseBBox } from './schemas.js';

/** Register every HTTP route. Each group is small on purpose — later phases grow them. */
export function registerRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { config, providers, cache, meter, repo, data } = ctx;

  // ---- /health ---------------------------------------------------------------------------
  // Data versions, the startup sequence's result, every feed's and camera source's last success,
  // and provider error rates. Spend and budgets are ops-only (/meter, /ops/budget).
  // 200 when serving; 503 while not ready (a startup check failed: no routes are served), so any
  // HTTP monitor pointed at /health pages on it. The body says which step failed and why.
  app.get('/health', async (_req, reply) => {
    const [dbUp, cacheUp, routing, feeds, cameraSources] = await Promise.all([
      repo.ping(),
      cache.ping(),
      providers.routing.status(),
      ctx.traffic.feeds().catch(() => []),
      ctx.cameras.sourceHealth(config.ops.alerts.cameraSourceStaleSeconds).catch(() => []),
    ]);
    const dependencies: HealthResponse['dependencies'] = {
      db: ctx.external.db ? (dbUp ? 'up' : 'down') : 'not-configured',
      cache: ctx.external.cache ? (cacheUp ? 'up' : 'down') : 'not-configured',
      routing: providers.routing.name === 'mock' ? 'not-configured' : routing.up ? 'up' : 'down',
    };
    const readiness = ctx.readiness.current();
    const status = !readiness.ready ? 'not_ready' : Object.values(dependencies).includes('down') || feeds.some((f) => f.status === 'STALE') ? 'degraded' : 'ok';
    const snap = meter.snapshot();
    const provider_errors: HealthResponse['provider_errors'] = {};
    for (const p of Object.keys(snap.dailyRequests)) {
      provider_errors[p] = { requests: snap.dailyRequests[p] ?? 0, errors: snap.dailyErrors[p] ?? 0, error_rate: snap.errorRate[p] ?? null };
    }
    const body: HealthResponse = {
      status,
      ready: readiness.ready,
      service: 'drayvision-api',
      version: ctx.build.version,
      git_sha: ctx.build.gitSha,
      environment: config.environment,
      data_versions: {
        routing_graph: routing.graphVersion ?? data.routingGraphVersion,
        routing_engine: data.routingEngineVersion,
        restrictions: data.restrictions.current.version,
        facilities: data.facilitiesVersion,
        rights_registry: RIGHTS_REGISTRY_VERSION,
        camera_registry: ctx.cameras.registryVersion,
      },
      dependencies,
      readiness,
      feeds: feeds.map((f) => ({ feed_id: f.feed_id, status: f.status, last_success_at: f.last_success_at, last_attempt_at: f.last_attempt_at })),
      camera_sources: cameraSources,
      rollout: ctx.rollout.status(ctx.sponsored.enabled()),
      provider_errors,
      time: ctx.now().toISOString(),
    };
    return reply.code(readiness.ready ? 200 : 503).send(body);
  });

  // ---- /ready ----------------------------------------------------------------------------
  // For the container healthcheck / load balancer: 200 only when every startup check passed.
  app.get('/ready', async (_req, reply) => {
    const r = ctx.readiness.current();
    return reply.code(r.ready ? 200 : 503).send({ ready: r.ready, failed: r.failed, reason: r.reason, checked_at: r.checked_at });
  });

  // ---- /meter (ops) ----------------------------------------------------------------------
  // Per-provider calls and estimated spend, per month and per UTC day, with alert thresholds.
  app.get('/meter', async (req) => {
    requireOps(req, config, ctx.env, 'The metering snapshot');
    return meter.snapshot();
  });

  // ---- /facilities -----------------------------------------------------------------------
  app.get<{ Querystring: { bbox?: string } }>('/facilities', async (req) => ({ facilities: await repo.facilities(parseBBox(req.query.bbox)) }));
  app.get<{ Params: { id: string } }>('/facilities/:id', async (req) => {
    const f = await repo.facility(req.params.id);
    if (!f) throw new NotFoundError(`Facility ${req.params.id} not found`);
    return f;
  });

  registerTileRoutes(app, ctx);
  registerProfileRoutes(app, ctx);
  registerRoutingRoutes(app, ctx);
  registerSafetyRoutes(app, ctx);
  registerTrafficRoutes(app, ctx);
  registerCameraRoutes(app, ctx);
  registerPreviewRoutes(app, ctx);
  registerContributionRoutes(app, ctx);
  registerPortRoutes(app, ctx);
  registerSponsoredRoutes(app, ctx);
  registerMetricsRoutes(app, ctx);
  registerOpsRoutes(app, ctx);
}
