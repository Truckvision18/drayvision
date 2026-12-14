import { createHash } from 'node:crypto';
import {
  EngineRouteSchema,
  IdSchema,
  SafetyResultSchema,
  navigationTarget,
  type NavigationTarget,
  RouteRequestSchema,
  TollEstimateSchema,
  TollProviderInfoSchema,
  TollRequestSchema,
  TOLL_UNAVAILABLE_TEXT,
  type CompleteTruckProfile,
  type LineCoordinates,
  type LngLat,
  type Route,
  type RouteResponse,
  type RouteToll,
  type TollEstimate,
} from '@drayvision/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveAccount } from '../auth.js';
import { stableKey } from '../cache/metered.js';
import { TollService, type TollCore } from '../providers/tolls/service.js';
import type { AppContext } from '../context.js';
import { HttpError, NotFoundError } from '../errors.js';
import { requireCompleteProfile } from '../profiles/guard.js';
import { RIGHTS_REGISTRY_VERSION } from '../rights/registry.js';
import { selectRoutes } from '../safety/select.js';
import { validateAndLog } from '../safety/service.js';
import { parseBody } from './schemas.js';

/** Profile fields that change what the engine or the safety layer does (toll pricing has its own: tollFingerprint). */
export function profileFingerprint(p: CompleteTruckProfile): string {
  const routing = { h: p.height_m, w: p.weight_kg, l: p.length_m, wd: p.width_m, a: p.axle_count, hz: p.hazmat };
  return createHash('sha256').update(stableKey(routing)).digest('hex').slice(0, 20);
}

/** One computation, shared by every driver whose request maps to the same key. */
const ComputedSchema = z.object({
  computed_at: z.string(),
  candidates: z.array(z.object({ route_id: z.string(), engine: EngineRouteSchema, safety: SafetyResultSchema })),
});
type Computed = z.infer<typeof ComputedSchema>;

/**
 * Everything that depends on a truck profile: routes, tolls, safety checks. Each requires a
 * COMPLETE profile owned by the caller (requireCompleteProfile) and records the exact profile
 * version it used.
 *
 * Route results are cached by (origin, destination, profile fingerprint, data versions,
 * departure bucket) with a short TTL, SHARED across drivers: many drivers planning the same
 * trip with the same truck spec cost one engine computation. The fingerprint is the
 * routing-relevant content of the exact profile version, so an edit that changes the truck can
 * never be served a route computed for the old one.
 *
 * Tolls are NOT part of that shared computation: they go through TollService, which caches
 * (and shares across drivers) only when the toll source's terms allow it — Tollsmart's don't.
 * A toll failure never blocks routing: the route comes back with toll UNAVAILABLE.
 */
export function registerRoutingRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { config, providers, cache, data } = ctx;
  const deps = { cache, meter: ctx.meter, config };
  const inflight = new Map<string, Promise<Computed>>();
  const tolls = new TollService(providers.tolls, deps, () => ctx.now());

  async function resolveDestination(
    body: z.output<typeof RouteRequestSchema>,
  ): Promise<{ point: LngLat; facilityId: string | null; target: NavigationTarget | null }> {
    if (body.destination_coords) return { point: body.destination_coords, facilityId: null, target: null };
    const id = body.destination_facility_id!;
    const facility = await ctx.repo.facility(id);
    if (!facility) throw new NotFoundError(`Facility ${id} not found`);
    // Phase 9: the VERIFIED truck entrance — never the street-address point when one exists. With
    // none verified, the address point, and the route says so ("not yet verified — navigating to
    // address"). With neither, no route: DrayVision does not guess a point for a truck.
    const target = navigationTarget(facility);
    if (target.kind === 'NONE') throw new HttpError(422, 'FACILITY_NO_TRUCK_ENTRANCE', target.message);
    return { point: target.coords, facilityId: facility.id, target };
  }

  /**
   * A per-driver toll estimate (their profile id/version). Kept for GET /tolls/:id only as long
   * as the source's rights allow storing it (Tollsmart: not at all — the device keeps its own).
   */
  async function issueEstimate(core: TollCore, cached: boolean, profile: CompleteTruckProfile, accountId: string, routeId: string | null, departure: Date): Promise<TollEstimate> {
    const estimate = TollEstimateSchema.parse({
      total: core.total,
      per_segment: core.per_segment,
      transponders_applied: core.transponders_applied,
      provider: core.provider,
      computed_at: core.computed_at,
      cache_key: core.cache_key,
      departure_time: departure.toISOString(),
      toll_estimate_id: ctx.ids(),
      route_id: routeId,
      currency: 'USD',
      is_estimate: true,
      cached,
      truck_profile_id: profile.id,
      truck_profile_version: profile.version,
    });
    const keep = tolls.retentionSeconds();
    if (keep > 0) await cache.set(`toll-estimate:${accountId}:${estimate.toll_estimate_id}`, JSON.stringify(estimate), keep).catch(() => undefined);
    return estimate;
  }

  /** The toll part of one route. Never throws: a toll failure is "unavailable", routing goes on. */
  async function routeToll(geometry: LineCoordinates, profile: CompleteTruckProfile, accountId: string, routeId: string, departure: Date): Promise<RouteToll> {
    const q = await tolls.quote(geometry, profile, departure);
    if (!q.ok) return { status: 'UNAVAILABLE', reason: q.reason, message: `${TOLL_UNAVAILABLE_TEXT}: ${q.message}` };
    return { status: 'ESTIMATED', estimate: await issueEstimate(q.core, q.cached, profile, accountId, routeId, departure) };
  }

  /**
   * Engine candidates → safety-validated (Phase 5, logged). The expensive, shareable part.
   * Every candidate — primary or alternate, initial or reroute — is validated.
   */
  async function compute(
    origin: LngLat,
    destination: LngLat,
    profile: CompleteTruckProfile,
    accountId: string,
    reason: 'initial' | 'reroute',
    exclude: LngLat[],
  ): Promise<Computed> {
    let engineRoutes: Awaited<ReturnType<typeof providers.routing.route>>;
    try {
      engineRoutes = await providers.routing.route({ origin, destination, profile, alternates: config.routing.alternates, exclude });
    } catch (e) {
      // The engine itself failed (not "no truck-legal route"): re-check readiness right away, so a
      // dead routing engine turns the API not-ready (and alerts) instead of failing route by route.
      if (!(e instanceof HttpError && e.statusCode === 422)) ctx.readiness.recheckSoon();
      throw e;
    }
    const candidates: Computed['candidates'] = [];
    for (const [i, engine] of engineRoutes.entries()) {
      const route_id = ctx.ids();
      const safety = await validateAndLog(ctx, { geometry: engine.geometry, profile, accountId, routeId: route_id, candidateIndex: i, reason });
      candidates.push({ route_id, engine, safety });
    }
    return { computed_at: ctx.now().toISOString(), candidates };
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
    // Live incidents to go around: only ones that are still current (fresh feed, not expired).
    const avoid = (await ctx.traffic.byIds(body.avoid_traffic.slice(0, config.traffic.maxAvoid))).sort((a, b) => a.id.localeCompare(b.id));
    const exclude = avoid.map((i) => i.location);

    const key = `route:${stableKey({
      o: origin,
      d: dest,
      fp: profileFingerprint(profile), // ← any routing-relevant profile edit → new key
      b: Math.floor(departure.getTime() / 1000 / config.routing.departureBucketSeconds),
      // data versions: a new graph / restrictions / engine / rights registry never reuses old results
      g: data.routingGraphVersion,
      rg: data.routingRegion,
      e: providers.routing.engine,
      r: data.restrictions.current.version,
      rr: RIGHTS_REGISTRY_VERSION,
      x: avoid.map((i) => i.id),
    })}`;
    const { computed } = await computeShared(key, () => compute(origin, dest, profile, accountId, body.reason, exclude));
    const live = await ctx.traffic.current();

    const all: Route[] = [];
    for (const [i, c] of computed.candidates.entries()) {
      // Tolls: computed at planning time, only for routes the safety layer did not reject (never
      // pay for a route we won't show), and never allowed to block the route.
      const toll: RouteToll =
        body.include_tolls && c.safety.status !== 'REJECT' ? await routeToll(c.engine.geometry, profile, accountId, c.route_id, departure) : { status: 'NOT_REQUESTED' };
      all.push({
        route_id: c.route_id,
        origin: body.origin,
        destination: destination.point,
        destination_facility_id: destination.facilityId,
        destination_target: destination.target,
        geometry: c.engine.geometry,
        maneuvers: c.engine.maneuvers,
        distance_m: c.engine.distance_m,
        duration_s: c.engine.duration_s,
        has_toll: c.engine.has_toll,
        has_ferry: c.engine.has_ferry,
        candidate_index: i,
        departure_time: departure.toISOString(),
        toll,
        traffic_on_route: await ctx.traffic.corridor(c.engine.geometry, 0, live.items),
        safety_result: c.safety,
        // Phase 14: decided per request from the current rollout files — never cached with the route.
        guidance: ctx.rollout.guidanceFor(c.engine.geometry, profile),
        data_versions: {
          routing_graph: c.engine.graph_version,
          routing_region: data.routingRegion,
          routing_engine: providers.routing.engine,
          restrictions: c.safety.restrictions_version,
          rights_registry: RIGHTS_REGISTRY_VERSION,
          truck_profile_id: profile.id,
          truck_profile_version: profile.version,
        },
        computed_at: computed.computed_at,
      });
    }
    // Phase 5 has veto power: REJECTed candidates are never offered; the first safe alternate is
    // promoted; if none is safe the driver gets "no verified safe route found" with the hazards.
    const response = { ...selectRoutes(all, profile), avoided_traffic: avoid.map((i) => i.id) };
    req.log.info(
      {
        route_ids: all.map((r) => r.route_id),
        validation_ids: all.map((r) => r.safety_result.validation_id),
        statuses: all.map((r) => r.safety_result.status),
        outcome: response.outcome,
        guidance: response.routes.map((r) => (r.guidance.mode === 'TURN_BY_TURN' ? 'TURN_BY_TURN' : `PLANNING_ONLY:${r.guidance.reason}`)),
        rollout_stage: ctx.rollout.stage,
        restrictions_version: data.restrictions.current.version,
        reason: body.reason,
      },
      'route safety decision',
    );
    return response;
  });

  // ---- POST /tolls, GET /tolls/:id, GET /tolls/provider ---------------------------------------
  app.post('/tolls', async (req) => {
    const body = parseBody(TollRequestSchema, req.body);
    const { accountId, profile } = await requireCompleteProfile(req, ctx, body.truck_profile_id);
    const departure = new Date(body.departure_time);
    const q = await tolls.quote(body.geometry as LineCoordinates, profile, departure);
    if (!q.ok) throw new HttpError(503, 'UPSTREAM_UNAVAILABLE', `${TOLL_UNAVAILABLE_TEXT}: ${q.message}`);
    return issueEstimate(q.core, q.cached, profile, accountId, body.route_id ?? null, departure);
  });

  /** Who computes toll estimates and what we send them — the app's consent text uses this. */
  app.get('/tolls/provider', async () => TollProviderInfoSchema.parse(tolls.info()));

  app.get('/tolls/:id', async (req) => {
    const accountId = resolveAccount(req, config.auth);
    const { id } = parseBody(z.object({ id: IdSchema }), req.params);
    const hit = await cache.get(`toll-estimate:${accountId}:${id}`).catch(() => null);
    if (!hit) throw new NotFoundError(`Toll estimate ${id} not found, expired, or not retained (the toll source's terms may not allow storing estimates)`);
    return TollEstimateSchema.parse(JSON.parse(hit));
  });
}
