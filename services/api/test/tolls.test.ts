import { RouteResponseSchema, sumsToTotal, TollEstimateSchema, TollProviderInfoSchema, type LineCoordinates, type LngLat } from '@drayvision/shared';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config/index.js';
import { createProviders, registerTollProvider } from '../src/providers/index.js';
import { mockTolls } from '../src/providers/tolls/mock.js';
import { geometryHash, tollFingerprint } from '../src/providers/tolls/service.js';
import { tollsmartError, TollsmartTolls } from '../src/providers/tolls/tollsmart.js';
import { TollUnavailableError, type TollProvider } from '../src/providers/tolls/types.js';
import { auth, createProfile, DEPARTURE, destination, engineWith, origin, OTHER_ACCOUNT, rig, testApp } from './helpers.js';
import { tollProviderContract } from './toll-provider.contract.js';

type App = ReturnType<typeof testApp>['app'];
const at = (p: LngLat): [number, number] => [p.lng, p.lat];
// ~12 km north–south: two 5 km mock gantries.
const longRoute: Array<[number, number]> = [at(origin), [-74.0, 40.76], [-74.0, 40.81]];
const otherRoute: Array<[number, number]> = [at(origin), [-73.99, 40.76], [-73.99, 40.81]];
const plan = (app: App, profileId: string, over: object = {}, account?: string) =>
  app.inject({
    method: 'POST',
    url: '/route',
    headers: auth(account),
    payload: { origin, destination_coords: destination, truck_profile_id: profileId, departure_time: DEPARTURE, include_tolls: true, ...over },
  });
const spyTolls = (base: TollProvider = mockTolls) => {
  const estimate = vi.fn(base.estimate.bind(base));
  return { provider: { ...base, estimate } as TollProvider, estimate };
};
const toll = (body: unknown, i = 0) => RouteResponseSchema.parse(body).routes[i]!.toll;

tollProviderContract('mock', () => mockTolls, { geometry: longRoute, profile: rig, departure: new Date(DEPARTURE) });

describe('cost discipline: tolls computed once at planning, reused until something material changes', () => {
  it('repeat planning of the same trip makes zero additional provider calls (same driver, other drivers, after the route cache expires)', async () => {
    const { provider, estimate } = spyTolls();
    const engine = engineWith(longRoute);
    // Route reuse OFF, so the engine recomputes — the toll estimate must still come from the toll cache.
    const { app } = testApp({ providers: { routing: engine, tolls: provider }, config: { cache: { ttlSeconds: { route: 0 } } } });
    const p = await createProfile(app);
    const first = toll((await plan(app, p.id)).json());
    for (let i = 0; i < 3; i++) await plan(app, p.id);
    const theirs = await createProfile(app, {}, OTHER_ACCOUNT); // same truck, another driver
    const shared = toll((await plan(app, theirs.id, {}, OTHER_ACCOUNT)).json());
    expect(engine.calls).toHaveBeenCalledTimes(5);
    expect(estimate).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({ status: 'ESTIMATED', estimate: { cached: false } });
    // The reused estimate keeps its ORIGINAL computed_at — never shown without its timestamp.
    expect(shared).toMatchObject({ status: 'ESTIMATED', estimate: { cached: true, truck_profile_id: theirs.id } });
    if (first.status === 'ESTIMATED' && shared.status === 'ESTIMATED') expect(shared.estimate.computed_at).toBe(first.estimate.computed_at);
  });

  it('re-opening a planned trip reads the estimate back without a provider call', async () => {
    const { provider, estimate } = spyTolls();
    const { app } = testApp({ providers: { routing: engineWith(longRoute), tolls: provider } });
    const p = await createProfile(app);
    const t = toll((await plan(app, p.id)).json());
    if (t.status !== 'ESTIMATED') throw new Error('expected an estimate');
    const again = TollEstimateSchema.parse((await app.inject({ url: `/tolls/${t.estimate.toll_estimate_id}`, headers: auth() })).json());
    expect(again.total).toBe(t.estimate.total);
    expect(estimate).toHaveBeenCalledTimes(1);
  });

  it('material changes recalculate: truck profile (axles, transponders), departure bucket, route geometry — a rename does not', async () => {
    const { provider, estimate } = spyTolls();
    const engine = engineWith(longRoute);
    const { app } = testApp({ providers: { routing: engine, tolls: provider } });
    const p = await createProfile(app);
    const total = async (over: object = {}) => {
      const t = toll((await plan(app, p.id, over)).json());
      return t.status === 'ESTIMATED' ? t.estimate.total : null;
    };
    const base = await total();
    expect(estimate).toHaveBeenCalledTimes(1);

    await app.inject({ method: 'PATCH', url: `/profiles/${p.id}`, headers: auth(), payload: { expected_version: 1, name: 'Renamed rig' } });
    await total();
    expect(estimate).toHaveBeenCalledTimes(1); // not material for tolls

    await app.inject({ method: 'PATCH', url: `/profiles/${p.id}`, headers: auth(), payload: { expected_version: 2, axle_count: 6 } });
    const sixAxles = await total();
    expect(estimate).toHaveBeenCalledTimes(2);
    expect(sixAxles).toBeGreaterThan(base!);

    await app.inject({ method: 'PATCH', url: `/profiles/${p.id}`, headers: auth(), payload: { expected_version: 3, transponders: [] } });
    const noPass = await total();
    expect(estimate).toHaveBeenCalledTimes(3);
    expect(noPass).toBeGreaterThan(sixAxles!);

    await total({ departure_time: '2026-11-06T13:10:00.000Z' }); // same 15-min bucket
    expect(estimate).toHaveBeenCalledTimes(3);
    await total({ departure_time: '2026-11-06T13:20:00.000Z' }); // next bucket
    expect(estimate).toHaveBeenCalledTimes(4);
  });

  it('a different route geometry is a different estimate', async () => {
    const { provider, estimate } = spyTolls();
    const { app } = testApp({ providers: { routing: engineWith(longRoute, otherRoute), tolls: provider } });
    const body = RouteResponseSchema.parse((await plan(app, (await createProfile(app)).id)).json());
    expect(estimate).toHaveBeenCalledTimes(2); // one per candidate
    expect(new Set(body.routes.map((r) => (r.toll.status === 'ESTIMATED' ? r.toll.estimate.cache_key : null))).size).toBe(2);
  });

  it('the cache key is (route geometry hash, truck pricing fingerprint, departure bucket) and the price is for the bucket start', async () => {
    const { provider, estimate } = spyTolls();
    const { app } = testApp({ providers: { routing: engineWith(longRoute), tolls: provider } });
    const p = await createProfile(app);
    const t = toll((await plan(app, p.id, { departure_time: '2026-11-06T13:07:30.000Z' })).json());
    if (t.status !== 'ESTIMATED') throw new Error('expected an estimate');
    expect(t.estimate.cache_key).toBe(`mock:g${geometryHash(longRoute)}:p${tollFingerprint({ ...rig, ...p } as never)}:b2026-11-06T13:00:00.000Z`);
    expect((estimate.mock.calls[0]![2] as Date).toISOString()).toBe('2026-11-06T13:00:00.000Z');
  });
});

describe('never block routing over a toll failure', () => {
  const down = (): TollProvider => ({ ...mockTolls, estimate: vi.fn(async () => Promise.reject(new Error('ECONNRESET'))) });

  it('provider down → the route is still offered, with "toll estimate unavailable"', async () => {
    const { app } = testApp({ providers: { routing: engineWith(longRoute), tolls: down() } });
    const res = await plan(app, (await createProfile(app)).id);
    expect(res.statusCode).toBe(200);
    const body = RouteResponseSchema.parse(res.json());
    expect(body.outcome).toBe('ROUTES');
    expect(body.routes[0]!.toll).toMatchObject({ status: 'UNAVAILABLE', reason: 'PROVIDER_DOWN', message: expect.stringMatching(/^Toll estimate unavailable/) });
  });

  it('a failing provider is not hammered: no calls during the backoff, retried after it', async () => {
    const provider = down();
    let now = Date.parse('2026-11-06T12:00:00Z');
    const { app, ctx } = testApp({ providers: { routing: engineWith(longRoute), tolls: provider }, config: { cache: { ttlSeconds: { route: 0 } } } });
    ctx.now = () => new Date(now);
    const p = await createProfile(app);
    await plan(app, p.id);
    await plan(app, p.id);
    expect(provider.estimate).toHaveBeenCalledTimes(1);
    now += (ctx.config.tolls.failureBackoffSeconds + 1) * 1000;
    await plan(app, p.id);
    expect(provider.estimate).toHaveBeenCalledTimes(2);
  });

  it('over the provider quota → unavailable (PROVIDER_QUOTA), routing unaffected', async () => {
    const quota: TollProvider = { ...mockTolls, estimate: async () => Promise.reject(tollsmartError(429, { error: { code: 'MONTHLY_LIMIT', retryable: false, request_id: 'r-1' } })) };
    const { app } = testApp({ providers: { routing: engineWith(longRoute), tolls: quota } });
    const body = RouteResponseSchema.parse((await plan(app, (await createProfile(app)).id)).json());
    expect(body.routes[0]!.toll).toMatchObject({ status: 'UNAVAILABLE', reason: 'PROVIDER_QUOTA' });
  });

  it('our own monthly budget hard stop → unavailable (BUDGET), routing unaffected', async () => {
    const { app } = testApp({
      providers: { routing: engineWith(longRoute, otherRoute) },
      // one call = 0.01 / 0.008 = 125 % of the toll budget = the hard stop
      config: { budgets: { unitCostUsd: { tolls: 0.01 }, monthlyUsd: { tolls: 0.008 } } },
    });
    const body = RouteResponseSchema.parse((await plan(app, (await createProfile(app)).id)).json());
    expect(body.routes.map((r) => r.toll.status)).toEqual(['ESTIMATED', 'UNAVAILABLE']);
    expect(body.routes[1]!.toll).toMatchObject({ reason: 'BUDGET' });
  });

  it('a quote whose segments do not add up is never shown', async () => {
    const bad: TollProvider = { ...mockTolls, estimate: async () => ({ total: 10, per_segment: [{ facility: 'X', amount: 4, payment: 'CASH' }], currency: 'USD', provider: 'bad', transponders_applied: [] }) };
    const { app } = testApp({ providers: { routing: engineWith(longRoute), tolls: bad } });
    expect(toll((await plan(app, (await createProfile(app)).id)).json())).toMatchObject({ status: 'UNAVAILABLE', reason: 'PROVIDER_DOWN' });
  });

  it('POST /tolls answers 503 "toll estimate unavailable" instead of an estimate', async () => {
    const { app } = testApp({ providers: { tolls: down() } });
    const p = await createProfile(app);
    const res = await app.inject({ method: 'POST', url: '/tolls', headers: auth(), payload: { geometry: longRoute, truck_profile_id: p.id, departure_time: DEPARTURE } });
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toMatch(/^Toll estimate unavailable/);
  });
});

describe('per-segment tolls sum to the displayed total', () => {
  it('on every estimate the API returns, across random routes, trucks and departures', async () => {
    // (the per-device rate limit on /tolls is lifted for this many requests)
    const { app } = testApp({ config: { cache: { ttlSeconds: { route: 0 } }, rateLimits: { perDevice: { tolls: 1_000 } } } });
    const p = await createProfile(app);
    let seed = 7;
    const r = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    for (let i = 0; i < 40; i++) {
      const g: LineCoordinates = Array.from({ length: 2 + Math.floor(r() * 8) }, (_, k) => [-74 + r() * 0.3, 40.6 + k * 0.03 + r() * 0.02] as [number, number]);
      const axles = 2 + Math.floor(r() * 7);
      await app.inject({ method: 'PATCH', url: `/profiles/${p.id}`, headers: auth(), payload: { expected_version: i + 1, axle_count: axles } });
      const departure = new Date(Date.parse(DEPARTURE) + Math.floor(r() * 7 * 24) * 3_600_000).toISOString();
      const res = await app.inject({ method: 'POST', url: '/tolls', headers: auth(), payload: { geometry: g, truck_profile_id: p.id, departure_time: departure } });
      expect(res.statusCode).toBe(200);
      const est = TollEstimateSchema.parse(res.json()); // the schema itself refuses a mismatch
      expect(sumsToTotal(est.per_segment, est.total)).toBe(true);
    }
  });

  it('the shared schema rejects an estimate whose segments do not add up', () => {
    const ok = { toll_estimate_id: 't', route_id: null, currency: 'USD', total: 3.4, per_segment: [{ facility: 'A', amount: 1.2, payment: 'CASH' }, { facility: 'B', amount: 2.2, payment: 'TRANSPONDER' }], transponders_applied: [], is_estimate: true, provider: 'mock', computed_at: DEPARTURE, departure_time: DEPARTURE, cache_key: 'k', cached: false, truck_profile_id: 'p', truck_profile_version: 1 };
    expect(TollEstimateSchema.safeParse(ok).success).toBe(true);
    expect(TollEstimateSchema.safeParse({ ...ok, total: 3.5 }).success).toBe(false);
  });
});

describe('provider terms decide caching (rights registry)', () => {
  it('a source whose terms forbid caching (Tollsmart) is never cached or shared: every estimate is a fresh call, none is stored', async () => {
    const { provider, estimate } = spyTolls({ ...mockTolls, rightsId: 'tollsmart' });
    const { app } = testApp({ providers: { routing: engineWith(longRoute), tolls: provider } });
    const p = await createProfile(app);
    const a = toll((await plan(app, p.id)).json());
    await plan(app, p.id);
    expect(estimate).toHaveBeenCalledTimes(2);
    if (a.status !== 'ESTIMATED') throw new Error('expected an estimate');
    expect(a.estimate.cached).toBe(false);
    expect((await app.inject({ url: `/tolls/${a.estimate.toll_estimate_id}`, headers: auth() })).statusCode).toBe(404);
    const info = TollProviderInfoSchema.parse((await app.inject({ url: '/tolls/provider' })).json());
    expect(info.server_cache_allowed).toBe(false);
  });
});

describe('provider abstraction: a second vendor slots in by config', () => {
  it('a newly registered adapter is selected by config alone — route code untouched', async () => {
    const quote = vi.fn(async () => ({ total: 7.5, per_segment: [{ facility: 'Second Vendor Bridge', amount: 7.5, payment: 'TRANSPONDER' as const }], currency: 'USD' as const, provider: 'second-vendor v1', transponders_applied: [] }));
    registerTollProvider('second-vendor', () => ({ ...mockTolls, name: 'second-vendor', displayName: 'Second Vendor', estimate: quote }));
    const config = loadConfig('test', { providers: { tolls: 'second-vendor' } }, {});
    const providers = createProviders(config, {});
    const { app } = testApp({ providers: { routing: engineWith(longRoute), tolls: providers.tolls } });
    const t = toll((await plan(app, (await createProfile(app)).id)).json());
    expect(t).toMatchObject({ status: 'ESTIMATED', estimate: { total: 7.5, provider: 'second-vendor v1' } });
    expect(quote).toHaveBeenCalledTimes(1);
  });

  it('an unknown provider fails at boot, naming the known ones', () => {
    const config = loadConfig('test', { providers: { tolls: 'nope' } }, {});
    expect(() => createProviders(config, {})).toThrow(/not a registered toll provider.*mock, tollsmart/);
  });

  it('Tollsmart is wired but reports "unavailable" until its documented request format is implemented — routing is unaffected', async () => {
    expect(() => new TollsmartTolls({})).toThrow(/TOLLSMART_API_KEY/);
    const ts = new TollsmartTolls({ TOLLSMART_API_KEY: 'k', TOLLSMART_BASE_URL: 'https://example.invalid' });
    await expect(ts.estimate()).rejects.toBeInstanceOf(TollUnavailableError);
    const { app } = testApp({ providers: { routing: engineWith(longRoute), tolls: ts } });
    const res = await plan(app, (await createProfile(app)).id);
    expect(res.statusCode).toBe(200);
    expect(toll(res.json())).toMatchObject({ status: 'UNAVAILABLE', reason: 'NOT_CONFIGURED' });
  });

  it('maps Tollsmart errors from their documented fields only', () => {
    expect(tollsmartError(502, { error: { code: 'OSM_EMPTY_RESPONSE', retryable: true, request_id: 'abc' } })).toMatchObject({ reason: 'PROVIDER_DOWN', retryable: true, message: expect.stringMatching(/OSM_EMPTY_RESPONSE.*abc/) });
    expect(tollsmartError(429, null)).toMatchObject({ reason: 'PROVIDER_QUOTA' });
  });
});

describe('metering: every provider call counted per day, with an alert threshold (ops)', () => {
  it('daily toll calls and estimated spend are visible on /meter, and crossing the threshold raises an alert', async () => {
    const { app } = testApp({
      providers: { routing: engineWith(longRoute, otherRoute) },
      config: { budgets: { dailyCallAlert: { tolls: 2 }, unitCostUsd: { tolls: 0.02 } } },
    });
    await plan(app, (await createProfile(app)).id);
    const m = (await app.inject({ url: '/meter' })).json();
    expect(m.dailyCalls.tolls).toBe(2);
    expect(m.dailySpendUsd.tolls).toBeCloseTo(0.04, 6);
    expect(m.alerts).toEqual([{ provider: 'tolls', kind: 'DAILY_CALLS', value: 2, threshold: 2 }]);
  });

  it('/meter is ops-only outside dev/test', async () => {
    const { app } = testApp({ config: { environment: 'pilot' } as never, env: { OPS_TOKEN: 's3cret' } });
    expect((await app.inject({ url: '/meter' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/meter', headers: { 'x-ops-token': 's3cret' } })).statusCode).toBe(200);
  });
});
