import { ManeuverSchema, RouteResponseSchema, type LngLat } from '@drayvision/shared';
import { describe, expect, it, vi } from 'vitest';
import { mockTolls } from '../src/providers/mock.js';
import { auth, createProfile, DEPARTURE, destination, engineWith, hazard, origin, OTHER_ACCOUNT, testApp } from './helpers.js';
import { datasetOf, RestrictionDatasets } from '../src/safety/dataset.js';

type App = ReturnType<typeof testApp>['app'];
const plan = (app: App, profileId: string, over: object = {}, account?: string) =>
  app.inject({ method: 'POST', url: '/route', headers: auth(account), payload: { origin, destination_coords: destination, truck_profile_id: profileId, departure_time: DEPARTURE, ...over } });

const at = (p: LngLat): [number, number] => [p.lng, p.lat];
const direct: Array<[number, number]> = [at(origin), at(destination)];
// An alternate that swings ~800 m east of the direct line.
const detour: Array<[number, number]> = [at(origin), [-73.99, 40.705], at(destination)];
const lowBridge = hazard({ id: 'bridge-1', type: 'LOW_CLEARANCE', value: 3.9, location: { lng: -74.0, lat: 40.705 } });

describe('route cache: identical requests share one computation (and one toll call)', () => {
  it('a repeat identical request is served without a second engine computation', async () => {
    const engine = engineWith(direct);
    const { app } = testApp({ providers: { routing: engine } });
    const p = await createProfile(app);
    const a = RouteResponseSchema.parse((await plan(app, p.id)).json());
    const b = RouteResponseSchema.parse((await plan(app, p.id)).json());
    expect(engine.calls).toHaveBeenCalledTimes(1);
    expect(b.routes[0]!.route_id).toBe(a.routes[0]!.route_id);
  });

  it('is shared across DRIVERS with the same truck spec; each response carries the requester’s own profile', async () => {
    const engine = engineWith(direct);
    const estimate = vi.fn(mockTolls.estimate);
    const { app } = testApp({ providers: { routing: engine, tolls: { ...mockTolls, estimate } } });
    const mine = await createProfile(app);
    const theirs = await createProfile(app, {}, OTHER_ACCOUNT);
    const a = (await plan(app, mine.id, { include_tolls: true })).json();
    const b = (await plan(app, theirs.id, { include_tolls: true }, OTHER_ACCOUNT)).json();
    expect(engine.calls).toHaveBeenCalledTimes(1);
    expect(estimate).toHaveBeenCalledTimes(1); // one metered toll call for both drivers
    expect(a.routes[0].data_versions.truck_profile_id).toBe(mine.id);
    expect(b.routes[0].data_versions.truck_profile_id).toBe(theirs.id);
    // Toll estimates are issued per driver (their profile), and only they can read theirs.
    const [ta, tb] = [a.routes[0].toll.estimate, b.routes[0].toll.estimate];
    expect(ta.toll_estimate_id).not.toBe(tb.toll_estimate_id);
    expect((await app.inject({ url: `/tolls/${tb.toll_estimate_id}`, headers: auth(OTHER_ACCOUNT) })).json()).toMatchObject({ truck_profile_id: theirs.id, cached: true });
  });

  it('concurrent identical requests (many drivers at once) still cost one computation', async () => {
    const engine = engineWith(direct);
    const { app } = testApp({ providers: { routing: engine } });
    const p = await createProfile(app);
    const results = await Promise.all(Array.from({ length: 5 }, () => plan(app, p.id)));
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    expect(engine.calls).toHaveBeenCalledTimes(1);
  });

  it('a different truck spec is a different computation', async () => {
    const engine = engineWith(direct);
    const { app } = testApp({ providers: { routing: engine } });
    await plan(app, (await createProfile(app)).id);
    await plan(app, (await createProfile(app, { height_m: 3.5 })).id);
    expect(engine.calls).toHaveBeenCalledTimes(2);
  });

  it('a name-only edit keeps sharing the result, stamped with the new profile version', async () => {
    const engine = engineWith(direct);
    const { app } = testApp({ providers: { routing: engine } });
    const p = await createProfile(app);
    await plan(app, p.id);
    await app.inject({ method: 'PATCH', url: `/profiles/${p.id}`, headers: auth(), payload: { expected_version: 1, name: 'renamed' } });
    const r = (await plan(app, p.id)).json();
    expect(engine.calls).toHaveBeenCalledTimes(1);
    expect(r.routes[0].data_versions.truck_profile_version).toBe(2);
  });

  it('a new departure bucket or new data versions force a fresh computation', async () => {
    const engine = engineWith(direct);
    const { app, ctx } = testApp({ providers: { routing: engine } });
    const p = await createProfile(app);
    await plan(app, p.id);
    await plan(app, p.id, { departure_time: '2026-11-06T13:05:00.000Z' }); // same 15-min bucket
    expect(engine.calls).toHaveBeenCalledTimes(1);
    await plan(app, p.id, { departure_time: '2026-11-06T14:00:00.000Z' }); // next bucket
    expect(engine.calls).toHaveBeenCalledTimes(2);
    ctx.data.restrictions = new RestrictionDatasets(datasetOf([], 'test-restrictions-2', ctx.config.safety)); // restrictions dataset updated
    await plan(app, p.id, { departure_time: '2026-11-06T14:00:00.000Z' });
    expect(engine.calls).toHaveBeenCalledTimes(3);
  });

  it('the TTL is config: 0 disables reuse entirely', async () => {
    const engine = engineWith(direct);
    const { app } = testApp({ providers: { routing: engine }, config: { cache: { ttlSeconds: { route: 0 } } } });
    const p = await createProfile(app);
    await plan(app, p.id);
    await plan(app, p.id);
    expect(engine.calls).toHaveBeenCalledTimes(2);
  });
});

describe('candidates: an unsafe primary is rejected and a safe alternate promoted', () => {
  it('asks the engine for up to 3 alternates', async () => {
    const engine = engineWith(direct, detour);
    const { app } = testApp({ providers: { routing: engine } });
    await plan(app, (await createProfile(app)).id);
    expect(engine.calls.mock.calls[0]![0].alternates).toBe(3);
  });

  it('promotes the safe alternate instead of failing the driver', async () => {
    const { app } = testApp({ providers: { routing: engineWith(direct, detour) }, restrictions: [lowBridge] });
    const body = RouteResponseSchema.parse((await plan(app, (await createProfile(app)).id)).json());
    expect(body.primary_rejected).toBe(true);
    expect(body.routes.map((r) => r.candidate_index)).toEqual([1]);
    expect(body.rejected).toEqual([expect.objectContaining({ candidate_index: 0, safety_result: expect.objectContaining({ status: 'REJECT' }) })]);
  });

  it('every candidate is validated, and every route carries the extract date, region and engine', async () => {
    const { app } = testApp({ providers: { routing: engineWith(direct, detour) } });
    const body = RouteResponseSchema.parse((await plan(app, (await createProfile(app)).id)).json());
    expect(body.primary_rejected).toBe(false);
    for (const r of body.routes) {
      expect(r.safety_result.validated_at).toBeTruthy();
      expect(r.data_versions).toMatchObject({ routing_graph: '2026-11-01', routing_region: 'test-region', routing_engine: 'stub 1' });
      for (const m of r.maneuvers) expect(ManeuverSchema.parse(m)).toEqual(m);
    }
  });
});

describe('reroutes are new routes, validated like any other', () => {
  it('a reroute request goes through the same safety validation as an initial one', async () => {
    const { app } = testApp({ providers: { routing: engineWith(direct) }, restrictions: [lowBridge] });
    const p = await createProfile(app);
    const body = RouteResponseSchema.parse((await plan(app, p.id, { reason: 'reroute' })).json());
    expect(body.routes).toEqual([]); // the only candidate goes under the bridge → never shown
    expect(body.rejected[0]!.safety_result.status).toBe('REJECT');
    expect(body).toMatchObject({ outcome: 'NO_VERIFIED_SAFE_ROUTE', blocking_hazards: [expect.objectContaining({ hazard_id: lowBridge.id })] });
  });

  it('a reroute with a safe alternate promotes it, exactly like an initial request', async () => {
    const { app } = testApp({ providers: { routing: engineWith(direct, detour) }, restrictions: [lowBridge] });
    const body = (await plan(app, (await createProfile(app)).id, { reason: 'reroute' })).json();
    expect(body).toMatchObject({ primary_rejected: true, routes: [expect.objectContaining({ candidate_index: 1 })] });
  });

  it('rejects an unknown reason', async () => {
    const { app } = testApp();
    expect((await plan(app, (await createProfile(app)).id, { reason: 'skip-safety' })).statusCode).toBe(400);
  });
});
