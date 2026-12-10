import { CamerasResponseSchema, DestinationPreviewSchema, RouteResponseSchema, TileConfigSchema, TrafficResponseSchema, type LngLat } from '@drayvision/shared';
import { describe, expect, it, vi } from 'vitest';
import { DEGRADATION_ORDER, NEVER_STOPPED } from '../src/cache/meter.js';
import { MockImagery, mockStreetImage } from '../src/providers/imagery/index.js';
import { setMockTraffic } from '../src/providers/traffic/adapters/mock.js';
import { TrafficPoller } from '../src/providers/traffic/poller.js';
import { auth, createProfile, DEPARTURE, destination, engineWith, hazard, origin, sequentialIds, testApp } from './helpers.js';

/**
 * Phase 13 acceptance: the budget's degradation order fires at its thresholds — Street View
 * fallback off → tile prefetch off → camera refresh slowed — and never touches routing, safety
 * validation or traffic alerts.
 *
 * The budget is $7 for the month: 1,000 Google Street View images at the verified $7.00 per 1,000
 * (docs/COSTS.md), so N images = N / 10 % of the budget.
 */
const BUDGET = { budgets: { monthlyUsd: { total: 7 } } };
const H = { ...auth(), host: 'api.test', 'x-device-id': 'device-A' };
const BBOX = '-74.01,40.69,-73.99,40.73';
type T = ReturnType<typeof testApp>;

/** Spend until the month is at `fraction` of the budget (in whole Street View images). */
function spendTo(t: T, fraction: number): void {
  const target = Math.round(fraction * 1000);
  const have = t.ctx.meter.snapshot().calls.imagery ?? 0;
  if (target > have) t.ctx.meter.recordCall('imagery', target - have);
}

function ladderApp() {
  // Mapillary (free) has nothing near the gate, so the preview needs the paid Google fallback.
  const fallback = new MockImagery('google', (c) => [mockStreetImage(c, { id: 'pano-1' })], { searchMeter: 'imagery_metadata', imageMeter: 'imagery' });
  const googleSearch = vi.spyOn(fallback, 'getStreetLevel');
  const googleImage = vi.spyOn(fallback, 'fetchImage');
  const t = testApp({ config: BUDGET, providers: { imagery: { primary: new MockImagery('mapillary', () => []), fallback } } });
  return { ...t, googleSearch, googleImage };
}

/** What a driver's app gets from each of the three features the ladder may degrade. */
async function features(t: T) {
  const preview = DestinationPreviewSchema.parse((await t.app.inject({ url: '/facilities/fac-1/preview', headers: H })).json());
  const tiles = TileConfigSchema.parse((await t.app.inject({ url: '/tiles/config', headers: H })).json());
  const cams = CamerasResponseSchema.parse((await t.app.inject({ url: `/cameras?bbox=${BBOX}`, headers: H })).json()).cameras;
  const cam = cams.find((c) => c.id === 'mock:south-b')!; // AUTHORIZED_EMBED, refreshes every 60 s
  return {
    degradation: t.ctx.meter.activeDegradation(),
    street_view_fallback: preview.street_level.provider === 'google' ? 'ON' : 'OFF',
    tile_prefetch: tiles.prefetch.enabled ? 'ON' : 'OFF',
    camera_refresh_s: cam.display === 'EMBED' ? cam.refresh_interval_s : null,
  };
}

const flush = () => new Promise((r) => setImmediate(r));

describe('Phase 13 acceptance: the budget degradation order', () => {
  it('fires each step at its threshold, in order, and only ever touches those three features', async () => {
    const t = ladderApp();
    expect(DEGRADATION_ORDER).toEqual(['STREET_VIEW_FALLBACK_OFF', 'TILE_PREFETCH_OFF', 'CAMERA_REFRESH_SLOWED']);

    // Before the ladder: a Google image is served (and metered).
    const first = DestinationPreviewSchema.parse((await t.app.inject({ url: '/facilities/fac-1/preview', headers: H })).json());
    const imagePath = first.street_level.images[0]!.image_path;
    expect((await t.app.inject({ url: imagePath, headers: H })).statusCode).toBe(200);
    expect(t.googleImage).toHaveBeenCalledTimes(1);

    const seen: Array<[number, Awaited<ReturnType<typeof features>>]> = [];
    for (const f of [0.5, 0.8, 0.999, 1.0, 1.049, 1.05, 1.099, 1.1, 10]) {
      spendTo(t, f);
      seen.push([f, await features(t)]);
    }
    const SV = 'STREET_VIEW_FALLBACK_OFF';
    const TP = 'TILE_PREFETCH_OFF';
    const CAM = 'CAMERA_REFRESH_SLOWED';
    expect(seen).toEqual([
      [0.5, { degradation: [], street_view_fallback: 'ON', tile_prefetch: 'ON', camera_refresh_s: 60 }],
      [0.8, { degradation: [], street_view_fallback: 'ON', tile_prefetch: 'ON', camera_refresh_s: 60 }],
      [0.999, { degradation: [], street_view_fallback: 'ON', tile_prefetch: 'ON', camera_refresh_s: 60 }],
      // 100 %: step 1 — the paid Street View fallback is off; everything else unchanged.
      [1.0, { degradation: [SV], street_view_fallback: 'OFF', tile_prefetch: 'ON', camera_refresh_s: 60 }],
      [1.049, { degradation: [SV], street_view_fallback: 'OFF', tile_prefetch: 'ON', camera_refresh_s: 60 }],
      // 105 %: step 2 — route tile prefetch off.
      [1.05, { degradation: [SV, TP], street_view_fallback: 'OFF', tile_prefetch: 'OFF', camera_refresh_s: 60 }],
      [1.099, { degradation: [SV, TP], street_view_fallback: 'OFF', tile_prefetch: 'OFF', camera_refresh_s: 60 }],
      // 110 %: step 3 — camera proxy refresh slowed ×4 (capped at the 15-minute image age limit).
      [1.1, { degradation: [SV, TP, CAM], street_view_fallback: 'OFF', tile_prefetch: 'OFF', camera_refresh_s: 240 }],
      [10, { degradation: [SV, TP, CAM], street_view_fallback: 'OFF', tile_prefetch: 'OFF', camera_refresh_s: 240 }],
    ]);

    // Once step 1 is in force Google is not even asked, and its images are refused without a call.
    const searchesBefore = t.googleSearch.mock.calls.length;
    const paused = DestinationPreviewSchema.parse((await t.app.inject({ url: '/facilities/fac-1/preview', headers: H })).json());
    expect(paused.street_level).toMatchObject({ status: 'UNAVAILABLE', fallback_used: false, images: [] });
    expect(t.googleSearch.mock.calls.length).toBe(searchesBefore);
    const refused = await t.app.inject({ url: imagePath, headers: H });
    expect(refused.statusCode).toBe(503);
    expect(refused.json().error).toBe('FEATURE_PAUSED');
    expect(t.googleImage).toHaveBeenCalledTimes(1);

    // The alerts went out in the same order: 50 / 80 / 100 %, then each step, then the circuit breaker.
    await flush();
    const budgetAlerts = t.ctx.alerts.sent
      .filter((a) => a.kind.startsWith('BUDGET_'))
      .map((a) => [a.kind, (a.details.step ?? a.details.scope) as string, a.details.fraction ?? a.details.atFraction, a.severity]);
    expect(budgetAlerts).toEqual([
      ['BUDGET_THRESHOLD', 'total', 0.5, 'WARNING'],
      ['BUDGET_THRESHOLD', 'total', 0.8, 'WARNING'],
      ['BUDGET_THRESHOLD', 'total', 1, 'HIGH'],
      ['BUDGET_DEGRADATION', SV, 1, 'HIGH'],
      ['BUDGET_DEGRADATION', TP, 1.05, 'HIGH'],
      ['BUDGET_DEGRADATION', CAM, 1.1, 'HIGH'],
      ['BUDGET_HARD_STOP', 'total', 10, 'HIGH'], // the fraction it was at when it opened
    ]);
    // Never CRITICAL: that severity is reserved for the safety layer.
    expect(t.ctx.alerts.sent.some((a) => a.severity === 'CRITICAL')).toBe(false);
    // The ops view says the same.
    const budget = (await t.app.inject({ url: '/ops/budget' })).json().budget;
    expect(budget).toMatchObject({ degradation: [SV, TP, CAM], thresholdsCrossed: [0.5, 0.8, 1], neverDegraded: ['routing', 'safety validation', 'traffic alerts (traffic, feeds511)'] });
  });

  it('a step only fires at its own threshold: a budget with a wider ladder holds step 2 back until 120 %', async () => {
    const fallback = new MockImagery('google', (c) => [mockStreetImage(c)], { searchMeter: 'imagery_metadata', imageMeter: 'imagery' });
    const t = testApp({
      config: {
        ...BUDGET,
        budgets: {
          ...BUDGET.budgets,
          degradation: [
            { step: 'STREET_VIEW_FALLBACK_OFF', atFraction: 1.0 },
            { step: 'TILE_PREFETCH_OFF', atFraction: 1.2 },
            { step: 'CAMERA_REFRESH_SLOWED', atFraction: 1.2 },
          ],
          hardStopAtFraction: 1.5,
        },
      },
      providers: { imagery: { primary: new MockImagery('mapillary', () => []), fallback } },
    });
    spendTo(t, 1.19);
    expect(t.ctx.meter.activeDegradation()).toEqual(['STREET_VIEW_FALLBACK_OFF']);
    spendTo(t, 1.2);
    expect(t.ctx.meter.activeDegradation()).toEqual(['STREET_VIEW_FALLBACK_OFF', 'TILE_PREFETCH_OFF', 'CAMERA_REFRESH_SLOWED']);
  });
});

// ---- routing, safety validation and traffic alerts never degrade ---------------------------------

const at = (p: LngLat): [number, number] => [p.lng, p.lat];
const direct: Array<[number, number]> = [at(origin), at(destination)];
const detour: Array<[number, number]> = [at(origin), [-73.99, 40.705], at(destination)];
// A structure below a 13'6" rig on the direct line: the safety layer must reject that route.
const lowBridge = hazard({ id: 'nbi-low', type: 'LOW_CLEARANCE', value: 3.9, location: { lng: -74.0, lat: 40.705 } });

/** The same driver session in two deployments: one has spent nothing, the other 10× its budget. */
async function session(spentFraction: number) {
  setMockTraffic(null); // the mock feed's default incident (statically imported: vitest can't resolve the registry's dynamic import)
  const t = testApp({ config: BUDGET, providers: { routing: engineWith(direct, detour) }, restrictions: [lowBridge], ids: sequentialIds() });
  if (spentFraction > 0) {
    spendTo(t, spentFraction);
    t.ctx.meter.recordCall('tiles', 10_000_000); // and the tile bill too
  }
  const p = await createProfile(t.app);
  const route = await t.app.inject({ method: 'POST', url: '/route', headers: auth(), payload: { origin, destination_coords: destination, truck_profile_id: p.id, departure_time: DEPARTURE } });
  const validate = await t.app.inject({ method: 'POST', url: '/safety/validate', headers: auth(), payload: { geometry: direct, truck_profile_id: p.id } });
  const fetcher = vi.fn(async () => ({ status: 200, text: async () => '' }));
  await new TrafficPoller({ config: t.ctx.config, cache: t.ctx.cache, meter: t.ctx.meter, env: {}, fetcher, now: () => t.ctx.now() }).tick();
  const traffic = await t.app.inject({ url: '/traffic?bbox=-74.2,40.6,-73.9,40.8', headers: { 'x-device-id': 'device-A' } });
  // Profile ids are random per deployment; everything else must match byte for byte.
  const norm = (body: string) => body.split(p.id).join('<profile>');
  return { t, route, validate, traffic, bodies: { route: norm(route.body), validate: norm(validate.body), traffic: norm(traffic.body) } };
}

describe('Phase 13 acceptance: routing, safety validation and traffic alerts never degrade for cost', () => {
  it('at 10× the budget, routes, safety validations and traffic are byte-identical to a deployment that has spent nothing', async () => {
    const calm = await session(0);
    const broke = await session(10);
    expect(broke.t.ctx.meter.totalFraction()).toBeGreaterThan(10);
    expect(broke.t.ctx.meter.activeDegradation()).toEqual([...DEGRADATION_ORDER]);
    expect(broke.t.ctx.meter.budget().hardStopped.length).toBeGreaterThan(0); // the circuit breaker is open for priced providers

    for (const s of [calm, broke]) {
      expect(s.route.statusCode).toBe(200);
      expect(s.validate.statusCode).toBe(200);
      expect(s.traffic.statusCode).toBe(200);
    }
    expect(broke.bodies).toEqual(calm.bodies);

    // …and they are the real thing, not an empty "degraded" answer: the unsafe primary is rejected,
    // the safe detour served, the low bridge caught by validation, the traffic feed polled and shown.
    const r = RouteResponseSchema.parse(broke.route.json());
    expect(r.routes).toHaveLength(1);
    expect(r.rejected[0]!.safety_result).toMatchObject({ status: 'REJECT', violations: [expect.objectContaining({ hazard_id: 'nbi-low' })] });
    expect(broke.validate.json().safety_result.status).toBe('REJECT');
    const traffic = TrafficResponseSchema.parse(broke.traffic.json());
    expect(traffic.items.map((i) => i.id)).toEqual(['mock:crash-1']);
    expect(traffic.feeds[0]).toMatchObject({ feed_id: 'mock', status: 'OK' });
  });

  it('no budget state can stop a traffic feed, and routing / safety are not metered providers at all', async () => {
    const t = testApp({ config: BUDGET });
    spendTo(t, 50);
    for (const p of NEVER_STOPPED) expect(t.ctx.meter.budgetState(p)).not.toBe('hard-stop');
    expect(t.ctx.meter.budgetState('imagery')).toBe('hard-stop');
    const providers = Object.keys(t.ctx.config.budgets.unitCostUsd);
    expect(providers).not.toContain('routing');
    expect(providers.some((p) => /safety|valhalla|route/.test(p))).toBe(false);
  });
});
