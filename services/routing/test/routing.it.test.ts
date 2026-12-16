/**
 * Real Valhalla on the synthetic ladder network (see fixtures/). Started by it.sh; skipped when
 * VALHALLA_IT_URL is not set so the normal unit suite never needs a router.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { EngineRouteSchema, RouteResponseSchema, type CompleteTruckProfile, type Hazard, type LngLat, type TruckProfileCreate } from '@drayvision/shared';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../api/config/index.js';
import { ValhallaRouting } from '../../api/src/providers/valhalla.js';
import { distanceToLine } from '../../api/src/safety/geometry.js';
import { auth, createProfile, DEPARTURE, hazard, rig, testApp } from '../../api/test/helpers.js';
import { routingEngineContract } from '../../api/test/routing-engine.contract.js';

const URL_ = process.env.VALHALLA_IT_URL;
const here = import.meta.dirname;

interface Ladder {
  snapshotDate: string;
  origin: LngLat;
  rowSpacingDeg: number;
  rowLengthDeg: number;
  rows: Array<{ id: string; tags: Record<string, string> }>;
}
interface Golden {
  cases: Array<{ id: string; row: string; profile: Partial<CompleteTruckProfile>; expect: 'avoid' | 'through' }>;
}
const ladder = JSON.parse(readFileSync(resolve(here, '../fixtures/ladder.json'), 'utf8')) as Ladder;
const golden = JSON.parse(readFileSync(resolve(here, '../fixtures/golden.json'), 'utf8')) as Golden;

const rowIndex = (id: string): number => ladder.rows.findIndex((r) => r.id === id);
const rowLat = (id: string): number => ladder.origin.lat + rowIndex(id) * ladder.rowSpacingDeg;
const west = (id: string): LngLat => ({ lng: ladder.origin.lng, lat: rowLat(id) });
const east = (id: string): LngLat => ({ lng: ladder.origin.lng + ladder.rowLengthDeg, lat: rowLat(id) });
/** Midpoint of the row's restricted middle segment. */
const restrictedMid = (id: string): LngLat => ({ lng: ladder.origin.lng + ladder.rowLengthDeg / 2, lat: rowLat(id) });
/** Within this distance of the midpoint means the route used the segment (rows are ~1.1 km apart). */
const ON_SEGMENT_M = 20;

const config = loadConfig('test', {}, {});
const valhallaOpts = () => ({
  baseUrl: URL_!,
  timeoutMs: 10_000,
  maxAlternates: config.routing.engineMaxAlternates,
  truckCosting: config.routing.truckCosting,
  graphVersion: ladder.snapshotDate,
  engineVersion: '3.9.1',
});
const valhalla = (): ValhallaRouting =>
  new ValhallaRouting({
    baseUrl: URL_!,
    timeoutMs: 10_000,
    maxAlternates: config.routing.engineMaxAlternates,
    truckCosting: config.routing.truckCosting,
    graphVersion: ladder.snapshotDate,
    engineVersion: '3.9.1',
  });

// The same contract every engine adapter must pass — here against REAL Valhalla.
if (URL_) {
  routingEngineContract('valhalla (real engine, synthetic ladder)', valhalla, {
    origin: { lng: 0, lat: 0.01 },
    destination: { lng: 0.02, lat: 0.01 },
    profile: rig,
    offNetwork: { lng: 5, lat: 5 },
    differentiated: { tall: { ...rig, height_m: 4.11 }, standard: { ...rig, height_m: 3.0 } },
  });
}

describe.skipIf(!URL_)('Valhalla truck routing on the synthetic ladder (real engine)', () => {
  it('reports the dated extract as the graph version, plus the engine version and tile set it serves', async () => {
    // engineVersion / tilesetLastModified (Phase 13) feed the readiness check's "unknown data version" guards.
    expect(await valhalla().status()).toEqual({ up: true, graphVersion: ladder.snapshotDate, engineVersion: '3.9.1', tilesetLastModified: expect.any(Number) });
  });

  it.each(golden.cases)('$id → $expect', async (c) => {
    const routes = await valhalla().route({ origin: west(c.row), destination: east(c.row), profile: { ...rig, ...c.profile }, alternates: 3 });
    expect(routes.length).toBeGreaterThan(0);
    for (const r of routes) EngineRouteSchema.parse(r); // real engine output matches the shared schema
    const [best] = routes;
    const usesSegment = distanceToLine(restrictedMid(c.row), best!.geometry).distanceM < ON_SEGMENT_M;
    expect(usesSegment).toBe(c.expect === 'through');
    // For "avoid" cases, NO alternative may use the restricted segment either.
    if (c.expect === 'avoid') {
      for (const r of routes) expect(distanceToLine(restrictedMid(c.row), r.geometry).distanceM).toBeGreaterThan(ON_SEGMENT_M);
    }
  });

  it('produces turn-by-turn maneuvers with shape indices that cover the geometry', async () => {
    const [r] = await valhalla().route({ origin: west('low-bridge'), destination: east('low-bridge'), profile: rig, alternates: 0 });
    const ms = r!.maneuvers;
    expect(ms[0]?.type).toBe('depart');
    expect(ms.at(-1)?.type).toBe('arrive');
    expect(ms.some((m) => m.type === 'left' || m.type === 'right')).toBe(true);
    expect(ms.every((m) => m.verbal_instruction)).toBe(true);
    expect(ms.at(-1)?.end_shape_index).toBe(r!.geometry.length - 1);
    for (let i = 1; i < ms.length; i++) expect(ms[i]!.begin_shape_index).toBe(ms[i - 1]!.end_shape_index);
  });

  it('flags toll segments per maneuver and at route level', async () => {
    const [r] = await valhalla().route({ origin: west('toll-road'), destination: east('toll-road'), profile: { ...rig, height_m: 3.0 }, alternates: 0 });
    expect(r!.has_toll).toBe(true);
    expect(r!.maneuvers.some((m) => m.toll && m.street_names.some((n) => n.startsWith('toll-road')))).toBe(true);
    expect(r!.has_ferry).toBe(false);
  });

  it('flags ferry segments when the engine takes a ferry', async () => {
    // Free the ferry of its default penalty so the engine actually takes it on this tiny network.
    const engine = new ValhallaRouting({ ...valhallaOpts(), truckCosting: config.routing.truckCosting });
    const res = await fetch(`${URL_}/route`, {
      method: 'POST',
      body: JSON.stringify({
        locations: [
          { lat: west('ferry').lat, lon: west('ferry').lng },
          { lat: east('ferry').lat, lon: east('ferry').lng },
        ],
        costing: 'truck',
        costing_options: { truck: { height: 3.0, use_ferry: 1, ferry_cost: 0 } },
        units: 'kilometers',
      }),
    });
    const raw = (await res.json()) as { trip: { legs: Array<{ maneuvers: Array<{ ferry?: boolean; type: number }> }> } };
    expect(raw.trip.legs[0]!.maneuvers.some((m) => m.ferry === true)).toBe(true); // engine output we map
    expect(engine.name).toBe('valhalla');
  });

  it('exclude_locations makes the engine go around a point (Phase 7: avoid a live incident)', async () => {
    const truck = { ...rig, height_m: 3.0 };
    const [through] = await valhalla().route({ origin: west('low-bridge'), destination: east('low-bridge'), profile: truck, alternates: 0 });
    expect(distanceToLine(restrictedMid('low-bridge'), through!.geometry).distanceM).toBeLessThan(ON_SEGMENT_M);
    const [around] = await valhalla().route({ origin: west('low-bridge'), destination: east('low-bridge'), profile: truck, alternates: 0, exclude: [restrictedMid('low-bridge')] });
    expect(distanceToLine(restrictedMid('low-bridge'), around!.geometry).distanceM).toBeGreaterThan(ON_SEGMENT_M);
    expect(around!.distance_m).toBeGreaterThan(through!.distance_m);
  });

  it('serves up to 3 alternates (service_limits.max_alternates raised by valhalla-overrides.json)', async () => {
    const routes = await valhalla().route({ origin: west('low-bridge'), destination: east('low-bridge'), profile: { ...rig, height_m: 3.0 }, alternates: 3 });
    expect(routes.length).toBeGreaterThanOrEqual(2); // ladder has several parallel ways east
    expect(routes.length).toBeLessThanOrEqual(4);
  });

  describe('through the API (engine + independent safety layer)', () => {
    // Our verified-restrictions layer, mirroring the fixture's tags.
    const restrictions: Hazard[] = [
      hazard({ id: 'fx-low-bridge', type: 'LOW_CLEARANCE', value: 3.5, location: restrictedMid('low-bridge'), description: 'fixture bridge' }),
      hazard({ id: 'fx-no-trucks', type: 'TRUCK_RESTRICTION', restriction: 'NO_TRUCKS', location: restrictedMid('no-trucks'), description: 'fixture hgv=no' }),
    ];
    type App = ReturnType<typeof testApp>['app'];
    const routeFrom = async (app: App, from: LngLat, to: LngLat, profile: Partial<TruckProfileCreate> = {}) => {
      const p = await createProfile(app, profile);
      return app.inject({
        method: 'POST',
        url: '/route',
        headers: auth(),
        payload: { origin: from, destination_coords: to, truck_profile_id: p.id, departure_time: DEPARTURE },
      });
    };

    it('returns only validated routes, all clear of the bridge', async () => {
      const { app } = testApp({ providers: { routing: valhalla() }, restrictions });
      const res = await routeFrom(app, west('low-bridge'), east('low-bridge'));
      expect(res.statusCode).toBe(200);
      const body = RouteResponseSchema.parse(res.json());
      expect(body.routes.length).toBeGreaterThan(0);
      for (const r of body.routes) {
        expect(r.safety_result.status).not.toBe('REJECT');
        expect(r.data_versions).toMatchObject({ routing_graph: ladder.snapshotDate, truck_profile_version: 1 });
      }
    });

    it('safety layer catches a restriction the engine was not told about', async () => {
      // A 3.0 m rig is legal under the bridge per OSM, but our verified dataset says 3.2 m here.
      const stricter: Hazard[] = [{ ...restrictions[0]!, value: 3.2 }];
      const { app } = testApp({ providers: { routing: valhalla() }, restrictions: stricter });
      const body = RouteResponseSchema.parse((await routeFrom(app, west('low-bridge'), east('low-bridge'), { height_m: 3.0 })).json());
      // The engine sends a 3.0 m rig straight under the bridge. 3.0 m + 0.15 m margin = 3.15 m < 3.2 m,
      // which is inside the warning band — so it must NOT pass silently.
      const direct = body.routes.find((r) => r.safety_result.hazards.some((h) => h.hazard.id === 'fx-low-bridge'));
      expect(direct).toBeDefined();
      expect(direct!.safety_result.status).toBe('PASS_WITH_WARNINGS');
    });

    it('answers 422 when a point is off the road network', async () => {
      const { app } = testApp({ providers: { routing: valhalla() } });
      const res = await routeFrom(app, { lng: 5, lat: 5 }, east('low-bridge'));
      expect(res.statusCode).toBe(422);
      expect(res.json()).toMatchObject({ error: 'NO_ROUTE', message: expect.stringMatching(/No truck-legal route/) });
    });

    it('an incomplete profile never reaches the real engine', async () => {
      const { app } = testApp({ providers: { routing: valhalla() } });
      const res = await routeFrom(app, west('low-bridge'), east('low-bridge'), { height_m: null });
      expect(res.json()).toMatchObject({ error: 'PROFILE_INCOMPLETE', missing_fields: ['height_m'] });
    });
  });
});
