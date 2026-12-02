import { LngLatSchema, type HealthResponse } from '@drayvision/shared';
import type { FastifyInstance } from 'fastify';
import { meteredCall, stableKey } from '../cache/metered.js';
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
import { BadRequestError, parseBBox, parseBody } from './schemas.js';

/** Register every HTTP route. Each group is small on purpose — later phases grow them. */
export function registerRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { config, providers, cache, meter, repo, data } = ctx;
  const deps = { cache, meter, config };

  // ---- /health ---------------------------------------------------------------------------
  app.get('/health', async (): Promise<HealthResponse> => {
    const [dbUp, cacheUp, routing] = await Promise.all([repo.ping(), cache.ping(), providers.routing.status()]);
    const dependencies: HealthResponse['dependencies'] = {
      db: ctx.external.db ? (dbUp ? 'up' : 'down') : 'not-configured',
      cache: ctx.external.cache ? (cacheUp ? 'up' : 'down') : 'not-configured',
      routing: providers.routing.name === 'mock' ? 'not-configured' : routing.up ? 'up' : 'down',
    };
    // Routing being down is "degraded" until Phase 4 ships a graph; db/cache down is degraded too.
    const status = Object.values(dependencies).includes('down') ? 'degraded' : 'ok';
    return {
      status,
      service: 'drayvision-api',
      version: ctx.build.version,
      git_sha: ctx.build.gitSha,
      environment: config.environment,
      data_versions: {
        routing_graph: routing.graphVersion ?? data.routingGraphVersion,
        restrictions: data.restrictions.current.version,
        facilities: data.facilitiesVersion,
        rights_registry: RIGHTS_REGISTRY_VERSION,
        camera_registry: ctx.cameras.registryVersion,
      },
      dependencies,
      time: ctx.now().toISOString(),
    };
  });

  // ---- /meter (ops) ----------------------------------------------------------------------
  // Per-provider calls and estimated spend, per month and per UTC day, with alert thresholds.
  app.get('/meter', async (req) => {
    requireOps(req, config, ctx.env, 'The metering snapshot');
    return meter.snapshot();
  });

  // ---- /imagery (Know Before You Go previews) --------------------------------------------
  app.get<{ Querystring: { lng?: string; lat?: string; heading?: string } }>('/imagery/preview', async (req, reply) => {
    const loc = parseBody(LngLatSchema, { lng: Number(req.query.lng), lat: Number(req.query.lat) });
    const heading = Number(req.query.heading ?? 0);
    if (!Number.isFinite(heading)) throw new BadRequestError('heading must be a number');
    const r = await meteredCall(
      deps,
      { provider: 'imagery', rightsId: providers.imagery.rightsId, key: stableKey({ loc, heading }) },
      async () => {
        const img = await providers.imagery.preview(loc, heading);
        return { contentType: img.contentType, b64: img.body.toString('base64') };
      },
    );
    return reply.type(r.value.contentType).send(Buffer.from(r.value.b64, 'base64'));
  });

  // ---- /facilities -----------------------------------------------------------------------
  app.get<{ Querystring: { bbox?: string } }>('/facilities', async (req) => ({ facilities: await repo.facilities(parseBBox(req.query.bbox)) }));
  app.get<{ Params: { id: string } }>('/facilities/:id', async (req) => {
    const f = await repo.facility(req.params.id);
    if (!f) throw new NotFoundError(`Facility ${req.params.id} not found`);
    return f;
  });

  // ---- /ports ----------------------------------------------------------------------------
  app.get('/ports', async () => {
    const ports = (await repo.facilities(null)).filter((f) => f.kind === 'PORT_TERMINAL');
    const waits = await repo.latestWaitTimes(ports.map((p) => p.id));
    return { ports: ports.map((p) => ({ ...p, latest_wait: waits.find((w) => w.facility_id === p.id) ?? null })) };
  });

  // ---- /sponsored ------------------------------------------------------------------------
  app.get<{ Querystring: { bbox?: string } }>('/sponsored', async (req) => {
    const listings = await repo.sponsored(parseBBox(req.query.bbox), ctx.now());
    // Sponsored content is ALWAYS labelled, whatever the DB says.
    return { listings: listings.map((l) => ({ ...l, label: 'Sponsored' as const })) };
  });

  registerTileRoutes(app, ctx);
  registerProfileRoutes(app, ctx);
  registerRoutingRoutes(app, ctx);
  registerSafetyRoutes(app, ctx);
  registerTrafficRoutes(app, ctx);
  registerCameraRoutes(app, ctx);
}
