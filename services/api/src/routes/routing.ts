import { createHash, randomUUID } from 'node:crypto';
import {
  EngineRouteSchema,
  IdSchema,
  SafetyResultSchema,
  primaryEntrance,
  RouteRequestSchema,
  RouteResponseSchema,
  SafetyValidateRequestSchema,
  TollEstimateSchema,
  TollRequestSchema,
  type CompleteTruckProfile,
  type LineCoordinates,
  type LngLat,
  type Route,
  type RouteResponse,
  type SafetyValidateResponse,
  type TollEstimate,
} from '@drayvision/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveAccount } from '../auth.js';
import { meteredCall, stableKey } from '../cache/metered.js';
import type { AppContext } from '../context.js';
import { HttpError, NotFoundError } from '../errors.js';
import { requireCompleteProfile } from '../profiles/guard.js';
import { RIGHTS_REGISTRY_VERSION } from '../rights/registry.js';
import { validateRoute } from '../safety/validate.js';
import { parseBody } from './schemas.js';

/** Profile fields that change what the engine, the safety layer or toll pricing does. */
export function profileFingerprint(p: CompleteTruckProfile, withTolls: boolean): string {
  const routing = { h: p.height_m, w: p.weight_kg, l: p.length_m, wd: p.width_m, a: p.axle_count, hz: p.hazmat };
  const tolls = withTolls ? { t: [...new Set(p.transponders.map((t) => t.network))].sort() } : {};
  return createHash('sha256').update(stableKey({ ...routing, ...tolls })).digest('hex').slice(0, 20);
}

const TollCoreSchema = TollEstimateSchema.pick({ total: true, items: true, transponders_applied: true, provider: true, computed_at: true });
type TollCore = z.infer<typeof TollCoreSchema>;

/** One computation, shared by every driver whose request maps to the same key. */
const ComputedSchema = z.object({
  computed_at: z.string(),
  candidates: z.array(z.object({ route_id: z.string(), engine: EngineRouteSchema, safety: SafetyResultSchema, toll: TollCoreSchema.nullable() })),
});
type Computed = z.infer<typeof ComputedSchema>;

/**
 * Everything that depends on a truck profile: routes, tolls, safety checks. Each requires a
 * COMPLETE profile owned by the caller (requireCompleteProfile) and records the exact profile
 * version it used.
 *
 * Route results are cached by (origin, destination, profile fingerprint, data versions,
 * departure bucket) with a short TTL, SHARED across drivers: many drivers planning the same
 * trip with the same truck spec cost one engine computation and one toll call. The fingerprint
 * is the routing-relevant content of the exact profile version, so an edit that changes the
 * truck can never be served a route computed for the old one.
 */
export function registerRoutingRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { config, providers, cache, data } = ctx;
  const deps = { cache, meter: ctx.meter, config };
  const inflight = new Map<string, Promise<Computed>>();

  async function resolveDestination(body: z.output<typeof RouteRequestSchema>): Promise<{ point: LngLat; facilityId: string | null }> {
    if (body.destination_coords) return { point: body.destination_coords, facilityId: null };
    const id = body.destination_facility_id!;
    const facility = await ctx.repo.facility(id);
    if (!facility) throw new NotFoundError(`Facility ${id} not found`);
    const entrance = primaryEntrance(facility);
    // Never fall back to the street address: trucks are routed to a known truck entrance or not at all.
    if (!entrance) throw new HttpError(422, 'FACILITY_NO_TRUCK_ENTRANCE', `${facility.name} has no truck entrance on file yet, so DrayVision can't route a truck there.`);
    return { point: entrance.coords, facilityId: facility.id };
  }

  /** Toll pricing for a geometry and truck spec — metered, cached, shared across drivers. */
  async function tollCore(geometry: LineCoordinates, profile: CompleteTruckProfile): Promise<{ core: TollCore; cached: boolean }> {
    const key = stableKey({ g: geometry, fp: profileFingerprint(profile, true) });
    const r = await meteredCall(deps, { provider: 'tolls', rightsId: providers.tolls.rightsId, key }, async () => {
      const est = await providers.tolls.estimate(geometry, profile);
      return TollCoreSchema.parse({ ...est, computed_at: ctx.now().toISOString() });
    });
    return { core: r.value, cached: r.cached };
  }

  /** A per-driver toll estimate (their profile id/version), retrievable via GET /tolls/:id. */
  async function issueEstimate(core: TollCore, cached: boolean, profile: CompleteTruckProfile, accountId: string, routeId: string | null): Promise<TollEstimate> {
    const estimate = TollEstimateSchema.parse({
      ...core,
      toll_estimate_id: randomUUID(),
      route_id: routeId,
      currency: 'USD',
      is_estimate: true,
      cached,
      truck_profile_id: profile.id,
      truck_profile_version: profile.version,
    });
    await cache.set(`toll-estimate:${accountId}:${estimate.toll_estimate_id}`, JSON.stringify(estimate), config.cache.ttlSeconds.tolls).catch(() => undefined);
    return estimate;
  }

  /** Engine candidates → safety-validated (Phase 5) → priced. The expensive, shareable part. */
  async function compute(origin: LngLat, destination: LngLat, profile: CompleteTruckProfile, includeTolls: boolean): Promise<Computed> {
    const engineRoutes = await providers.routing.route({ origin, destination, profile, alternates: config.routing.alternates });
    const now = ctx.now();
    const candidates: Computed['candidates'] = [];
    for (const engine of engineRoutes) {
      candidates.push({
        route_id: randomUUID(),
        engine,
        // Every candidate — primary, alternate, initial or reroute — goes through the safety layer.
        safety: validateRoute(engine.geometry, profile, data.restrictions, config.safety, now),
        toll: includeTolls ? (await tollCore(engine.geometry, profile)).core : null,
      });
    }
    return { computed_at: now.toISOString(), candidates };
  }

  /** Cache lookup → in-flight join → compute. Concurrent identical requests share one computation. */
  async function computeShared(key: string, fn: () => Promise<Computed>): Promise<{ computed: Computed; fresh: boolean }> {
    const hit = await cache.get(key).catch(() => null);
    if (hit) {
      const parsed = ComputedSchema.safeParse(JSON.parse(hit));
      if (parsed.success) return { computed: parsed.data, fresh: false };
    }
    const pending = inflight.get(key);
    if (pending) return { computed: await pending, fresh: false };
    const p = fn()
      .then(async (c) => {
        await cache.set(key, JSON.stringify(c), config.cache.ttlSeconds.route).catch(() => undefined);
        return c;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
    return { computed: await p, fresh: true };
  }

  const round = (v: number): number => Number(v.toFixed(config.routing.cacheCoordDecimals));

  // ---- POST /route ---------------------------------------------------------------------------
  app.post('/route', async (req): Promise<RouteResponse> => {
    const body = parseBody(RouteRequestSchema, req.body);
    const { accountId, profile } = await requireCompleteProfile(req, ctx, body.truck_profile_id);
    const destination = await resolveDestination(body);
    const departure = new Date(body.departure_time);
    const origin = { lng: round(body.origin.lng), lat: round(body.origin.lat) };
    const dest = { lng: round(destination.point.lng), lat: round(destination.point.lat) };

    const key = `route:${stableKey({
      o: origin,
      d: dest,
      fp: profileFingerprint(profile, body.include_tolls), // ← any routing-relevant profile edit → new key
      b: Math.floor(departure.getTime() / 1000 / config.routing.departureBucketSeconds),
      t: body.include_tolls,
      // data versions: a new graph / restrictions / engine / rights registry never reuses old results
      g: data.routingGraphVersion,
      rg: data.routingRegion,
      e: providers.routing.engine,
      r: data.restrictionsVersion,
      rr: RIGHTS_REGISTRY_VERSION,
    })}`;
    const { computed, fresh } = await computeShared(key, () => compute(origin, dest, profile, body.include_tolls));

    const all: Route[] = [];
    for (const [i, c] of computed.candidates.entries()) {
      const toll = c.toll ? await issueEstimate(c.toll, !fresh, profile, accountId, c.route_id) : null;
      all.push({
        route_id: c.route_id,
        origin: body.origin,
        destination: destination.point,
        destination_facility_id: destination.facilityId,
        geometry: c.engine.geometry,
        maneuvers: c.engine.maneuvers,
        distance_m: c.engine.distance_m,
        duration_s: c.engine.duration_s,
        has_toll: c.engine.has_toll,
        has_ferry: c.engine.has_ferry,
        candidate_index: i,
        departure_time: departure.toISOString(),
        toll_estimate_id: toll?.toll_estimate_id ?? null,
        safety_result: c.safety,
        data_versions: {
          routing_graph: c.engine.graph_version,
          routing_region: data.routingRegion,
          routing_engine: providers.routing.engine,
          restrictions: data.restrictionsVersion,
          rights_registry: RIGHTS_REGISTRY_VERSION,
          truck_profile_id: profile.id,
          truck_profile_version: profile.version,
        },
        computed_at: computed.computed_at,
      });
    }
    // An unsafe primary is rejected and the best safe alternate is promoted — the driver isn't failed outright.
    const navigable = config.safety.blockOnFail ? all.filter((r) => r.safety_result.status !== 'FAIL') : all;
    return {
      routes: navigable,
      rejected: all
        .filter((r) => !navigable.includes(r))
        .map((r) => ({ route_id: r.route_id, candidate_index: r.candidate_index, safety_result: r.safety_result })),
      primary_rejected: all[0]?.safety_result.status === 'FAIL',
    };
  });

  // ---- POST /tolls, GET /tolls/:id -----------------------------------------------------------
  app.post('/tolls', async (req) => {
    const body = parseBody(TollRequestSchema, req.body);
    const { accountId, profile } = await requireCompleteProfile(req, ctx, body.truck_profile_id);
    const { core, cached } = await tollCore(body.geometry as LineCoordinates, profile);
    return issueEstimate(core, cached, profile, accountId, body.route_id ?? null);
  });

  app.get('/tolls/:id', async (req) => {
    const accountId = resolveAccount(req, config.auth);
    const { id } = parseBody(z.object({ id: IdSchema }), req.params);
    const hit = await cache.get(`toll-estimate:${accountId}:${id}`).catch(() => null);
    if (!hit) throw new NotFoundError(`Toll estimate ${id} not found or expired`);
    return TollEstimateSchema.parse(JSON.parse(hit));
  });

  // ---- POST /safety/validate -----------------------------------------------------------------
  app.post('/safety/validate', async (req): Promise<SafetyValidateResponse> => {
    const body = parseBody(SafetyValidateRequestSchema, req.body);
    const { profile } = await requireCompleteProfile(req, ctx, body.truck_profile_id);
    return {
      safety_result: validateRoute(body.geometry as LineCoordinates, profile, data.restrictions, config.safety, ctx.now()),
      data_versions: {
        restrictions: data.restrictionsVersion,
        rights_registry: RIGHTS_REGISTRY_VERSION,
        truck_profile_id: profile.id,
        truck_profile_version: profile.version,
      },
    };
  });
}
