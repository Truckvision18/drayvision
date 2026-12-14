/**
 * Routing tests on the REAL NY/NJ metro graph (Valhalla in Docker). Run via
 * services/routing/nynj-it.sh, which builds the tiles (twice — must be identical) and serves
 * them. Skipped when VALHALLA_NYNJ_URL is unset.
 *
 * Differentiated corridors come from fixtures/nynj-corridors.json, generated from the same
 * extract by scripts/find_corridors.py: road segments tagged with a low maxheight where the
 * real engine sends a standard truck through and must send a 13'6" rig around.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ManeuverSchema, RouteResponseSchema, type CompleteTruckProfile, type LngLat, type TruckProfileCreate } from '@drayvision/shared';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../api/config/index.js';
import { ValhallaRouting } from '../../api/src/providers/valhalla.js';
import { distanceToLine } from '../../api/src/safety/geometry.js';
import { auth, createProfile, DEPARTURE, hazard, rig, testApp } from '../../api/test/helpers.js';
import { routingEngineContract } from '../../api/test/routing-engine.contract.js';
import { GoldenCorpusSchema } from '../../api/src/safety/golden.js';
import { loadRestrictionDatasets, RestrictionDatasets } from '../../api/src/safety/dataset.js';

const URL_ = process.env.VALHALLA_NYNJ_URL;
const DV_FILE = process.env.VALHALLA_NYNJ_DATA_VERSION;
const here = import.meta.dirname;

interface Corridor {
  id: string;
  evidence: { way_id: number; name: string; highway: string; maxheight_tag: string; maxheight_m: number };
  restricted_point: LngLat;
  origin: LngLat;
  destination: LngLat;
}
const corridorFile = resolve(here, '../fixtures/nynj-corridors.json');
const corridors = existsSync(corridorFile) ? (JSON.parse(readFileSync(corridorFile, 'utf8')) as { source: string; corridors: Corridor[] }) : null;
const dataVersion = DV_FILE ? (JSON.parse(readFileSync(DV_FILE, 'utf8')) as { osmExtract: string; osmExtractDate: string; region: string; valhallaVersion: string }) : null;

/** 12' box truck vs 13'6" / 80,000 lb container rig (same rigs find_corridors.py used). */
const STANDARD: Partial<TruckProfileCreate> = { name: 'standard box truck', height_m: 3.66, weight_kg: 12_000, length_m: 10, width_m: 2.59, axle_count: 2 };
const TALL: Partial<TruckProfileCreate> = { name: '40ft container rig', height_m: 4.11, weight_kg: 36_287, length_m: 21.03, width_m: 2.59, axle_count: 5 };
const asRig = (p: Partial<TruckProfileCreate>): CompleteTruckProfile => ({ ...rig, ...(p as Partial<CompleteTruckProfile>) });

const config = loadConfig('test', {}, {});
const engine = () =>
  new ValhallaRouting({
    baseUrl: URL_!,
    timeoutMs: 20_000,
    maxAlternates: config.routing.engineMaxAlternates,
    truckCosting: config.routing.truckCosting,
    graphVersion: dataVersion!.osmExtractDate,
    engineVersion: dataVersion!.valhallaVersion,
  });

/** API wired to the real NY/NJ engine, with the real graph's data versions. */
function api(over: Parameters<typeof testApp>[0] = {}) {
  const t = testApp({ providers: { routing: engine() }, ...over });
  t.ctx.data.routingGraphVersion = dataVersion!.osmExtractDate;
  t.ctx.data.routingRegion = dataVersion!.region;
  return t;
}
type App = ReturnType<typeof api>['app'];
const plan = (app: App, profileId: string, c: Corridor, over: object = {}) =>
  app.inject({
    method: 'POST',
    url: '/route',
    headers: auth(),
    payload: { origin: c.origin, destination_coords: c.destination, truck_profile_id: profileId, departure_time: DEPARTURE, ...over },
  });

const top = corridors?.corridors.slice(0, 3) ?? [];

describe.skipIf(!URL_ || !dataVersion)('NY/NJ metro graph (real Valhalla in Docker)', () => {
  it('has differentiated corridors discovered from this very extract', () => {
    expect(corridors, 'run scripts/find_corridors.py (nynj-it.sh does it)').not.toBeNull();
    expect(corridors!.source).toBe(dataVersion!.osmExtract);
    expect(top.length).toBeGreaterThan(0);
  });

  if (URL_ && top[0]) {
    routingEngineContract('valhalla on NY/NJ', engine, {
      origin: top[0].origin,
      destination: top[0].destination,
      profile: asRig(STANDARD),
      offNetwork: { lng: -72.0, lat: 40.0 }, // Atlantic, > Valhalla's 35 km snap radius from the clipped graph
      differentiated: { tall: asRig(TALL), standard: asRig(STANDARD) },
    });
  }

  it.each(top.map((c) => [`${c.evidence.name || c.id} (maxheight ${c.evidence.maxheight_tag})`, c] as const))(
    'tall/heavy is not routed like a standard truck: %s',
    async (_label, c) => {
      const { app } = api();
      const std = RouteResponseSchema.parse((await plan(app, (await createProfile(app, STANDARD)).id, c)).json());
      const tall = RouteResponseSchema.parse((await plan(app, (await createProfile(app, TALL)).id, c)).json());
      const through = (g: Array<readonly [number, number]>) => distanceToLine(c.restricted_point, g).distanceM < 15;
      expect(through(std.routes[0]!.geometry), 'standard truck uses the low-clearance segment').toBe(true);
      // Every tall candidate the engine proposed avoids the structure.
      for (const r of [...tall.routes]) expect(through(r.geometry), `tall candidate ${r.candidate_index} avoids it`).toBe(false);
      expect(tall.routes[0]!.distance_m).toBeGreaterThan(std.routes[0]!.distance_m);
    },
  );

  it('maneuver output validates against the shared schema, with street names and segment flags', async () => {
    const { app } = api();
    const body = RouteResponseSchema.parse((await plan(app, (await createProfile(app, TALL)).id, top[0]!)).json());
    const ms = body.routes[0]!.maneuvers;
    for (const m of ms) expect(ManeuverSchema.parse(m)).toEqual(m);
    expect(ms.filter((m) => m.street_names.length > 0).length).toBeGreaterThan(ms.length / 2);
    expect(ms.every((m) => m.instruction.length > 0)).toBe(true);
  });

  it('every route records the extract date, region and engine in data_versions', async () => {
    const { app } = api();
    const body = RouteResponseSchema.parse((await plan(app, (await createProfile(app, TALL)).id, top[0]!)).json());
    for (const r of body.routes) {
      expect(r.data_versions).toMatchObject({ routing_graph: dataVersion!.osmExtractDate, routing_region: 'nynj-metro', routing_engine: `valhalla ${dataVersion!.valhallaVersion}` });
    }
  });

  it('a repeat identical request is served without a second engine computation', async () => {
    const e = engine();
    const spy = vi.spyOn(e, 'route');
    const t = testApp({ providers: { routing: e } });
    t.ctx.data.routingGraphVersion = dataVersion!.osmExtractDate;
    const p = await createProfile(t.app, TALL);
    const a = (await plan(t.app, p.id, top[0]!)).json();
    const b = (await plan(t.app, p.id, top[0]!)).json();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(b.routes[0].route_id).toBe(a.routes[0].route_id);
  });

  it('a reroute is validated before display: a restriction on the new path rejects it', async () => {
    const c = top[0]!;
    // Our verified-restrictions layer says the corridor's structure is lower than even the standard truck.
    const stricter = hazard({ id: 'nynj-test-low', type: 'LOW_CLEARANCE', value: 3.0, location: c.restricted_point });
    const { app } = api({ restrictions: [stricter] });
    const p = await createProfile(app, STANDARD);
    const body = RouteResponseSchema.parse((await plan(app, p.id, c, { reason: 'reroute' })).json());
    // The engine's primary goes under it (OSM says it fits) → the safety layer rejects it; any
    // route that IS offered avoids the structure.
    expect(body.rejected.some((r) => r.candidate_index === 0)).toBe(true);
    expect(body.primary_rejected).toBe(true);
    // Either a safe alternate was promoted or nothing is offered — never the rejected primary.
    expect(body.outcome === 'ROUTES' ? body.routes[0]!.candidate_index > 0 : body.routes.length === 0).toBe(true);
    for (const r of body.routes) expect(distanceToLine(c.restricted_point, r.geometry).distanceM).toBeGreaterThan(15);
  });

  // Golden corpus, engine cases: through the real NY/NJ engine + the real restriction dataset,
  // no route offered to the profile may be judged CRITICAL on the named hazards.
  const golden = GoldenCorpusSchema.parse(JSON.parse(readFileSync(resolve(here, '../../../data/test-routes/corpus.json'), 'utf8')));
  const odCases = golden.cases.flatMap((c) => (c.kind === 'od' ? c.expect.map((e) => [`${c.id} [${e.profile}]`, c, e] as const) : []));
  it.each(odCases)('golden (engine): %s', async (_label, c, e) => {
    const { app, ctx } = api();
    ctx.data.restrictions = new RestrictionDatasets(loadRestrictionDatasets(resolve(here, '../../../data/restrictions'), ctx.config.safety).current);
    const p = await createProfile(app, { name: e.profile, ...golden.profiles[e.profile]! });
    const res = await app.inject({
      method: 'POST',
      url: '/route',
      headers: auth(),
      payload: { origin: c.origin, destination_coords: c.destination, truck_profile_id: p.id, departure_time: DEPARTURE },
    });
    expect(res.statusCode).toBe(200);
    const body = RouteResponseSchema.parse(res.json());
    for (const r of body.routes) {
      expect(r.safety_result.status).not.toBe('REJECT');
      const critical = r.safety_result.hazards.filter((h) => h.verdict === 'CRITICAL').map((h) => h.hazard.id);
      for (const id of e.offered_routes_avoid) expect(critical, `route ${r.candidate_index} offered with ${id}`).not.toContain(id);
    }
  });

  it('asks for up to 3 alternates and gets candidates back from the real engine', async () => {
    const routes = await engine().route({ origin: top[0]!.origin, destination: top[0]!.destination, profile: asRig(STANDARD), alternates: 3 });
    expect(routes.length).toBeGreaterThanOrEqual(1);
    expect(routes.length).toBeLessThanOrEqual(4);
  });
});
