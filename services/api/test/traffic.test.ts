import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RouteResponseSchema, TrafficCorridorResponseSchema, TrafficResponseSchema, type LngLat } from '@drayvision/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type AppConfig } from '../config/index.js';
import { MemoryCache } from '../src/cache/cache.js';
import { Meter } from '../src/cache/meter.js';
import { setMockTraffic } from '../src/providers/traffic/adapters/mock.js';
import { parseNj511Rss } from '../src/providers/traffic/adapters/nj511-rss.js';
import { mapNy511Event } from '../src/providers/traffic/adapters/ny511-events-v2.js';
import { TrafficPoller } from '../src/providers/traffic/poller.js';
import type { FeedConfig, Fetcher } from '../src/providers/traffic/types.js';
import type { RoutingProvider } from '../src/providers/types.js';
import { auth, createProfile, DEPARTURE, destination, engineWith, hazard, origin, testApp } from './helpers.js';

const fixtures = join(import.meta.dirname, 'fixtures');
const T0 = Date.parse('2026-11-30T21:00:00Z');
const at = (p: LngLat): [number, number] => [p.lng, p.lat];
const direct: Array<[number, number]> = [at(origin), at(destination)];
const detour: Array<[number, number]> = [at(origin), [-73.99, 40.705], at(destination)];
const onDirect = { lng: -74.0, lat: 40.705 };

const ny511Feed: FeedConfig = {
  id: 'ny511',
  adapter: 'ny511-events-v2',
  name: '511NY',
  attribution: 'powered by 511NY',
  enabled: true,
  pollSeconds: 60,
  rateLimit: { calls: 10, perSeconds: 60 },
  rightsId: 'ny511',
  options: { baseUrl: 'https://511ny.example.invalid', keyEnv: 'NY511_API_KEY' },
};

/** A stand-in for the 511NY v2 events endpoint, shaped like its documented fields. */
function ny511Fetcher(events: () => unknown[]) {
  const calls: string[] = [];
  const fetcher: Fetcher = async (url) => {
    calls.push(url);
    return { status: 200, text: async () => JSON.stringify(events()) };
  };
  return { fetcher, calls };
}
const nyEvent = (over: Record<string, unknown> = {}) => ({
  ID: 'NYSDOT-1001',
  EventType: 'accidentsAndIncidents',
  Severity: 'Major',
  RoadwayName: 'I-278',
  DirectionOfTravel: 'Eastbound',
  Description: 'Crash on I-278 eastbound at Exit 22, all lanes closed',
  LanesAffected: 'All lanes',
  IsFullClosure: true,
  Reported: T0 / 1000 - 600,
  LastUpdated: T0 / 1000 - 60,
  StartDate: T0 / 1000 - 600,
  PlannedEndDate: null,
  Latitude: onDirect.lat,
  Longitude: onDirect.lng,
  ...over,
});

function harness(over: { feeds?: FeedConfig[]; config?: Parameters<typeof loadConfig>[1]; env?: NodeJS.ProcessEnv; fetcher?: Fetcher; environment?: 'test' | 'pilot' } = {}) {
  let now = T0;
  const config: AppConfig = loadConfig(over.environment ?? 'test', { ...(over.config ?? {}), traffic: { feeds: over.feeds ?? [ny511Feed] } } as never, {});
  const t = testApp({ config: config as never, env: over.env ?? { NY511_API_KEY: 'k' } });
  t.ctx.now = () => new Date(now);
  const fetcher = over.fetcher ?? ny511Fetcher(() => [nyEvent()]).fetcher;
  const poller = new TrafficPoller({ config: t.ctx.config, cache: t.ctx.cache, meter: t.ctx.meter, env: over.env ?? { NY511_API_KEY: 'k' }, fetcher, now: () => new Date(now) });
  return {
    ...t,
    poller,
    advance: (ms: number) => {
      now += ms;
    },
    get now() {
      return now;
    },
  };
}

beforeEach(() => setMockTraffic(null));

describe('adapters map their source onto the shared type', () => {
  it('511NY v2 events (documented fields): type, severity, full closure, timestamps, planned end', () => {
    const i = mapNy511Event(nyEvent({ PlannedEndDate: T0 / 1000 + 3600 }), ny511Feed)!;
    expect(i).toMatchObject({
      id: 'ny511:NYSDOT-1001',
      type: 'INCIDENT',
      severity: 'MAJOR',
      blocking: true,
      severity_basis: 'SOURCE',
      roadway: 'I-278',
      direction: 'Eastbound',
      lanes: 'All lanes',
      source: { feed_id: 'ny511', attribution: 'powered by 511NY' },
      published_at: new Date(T0 - 60_000).toISOString(),
      expires_at: new Date(T0 + 3_600_000).toISOString(),
    });
    expect(mapNy511Event(nyEvent({ EventType: 'roadwork', Severity: 'Unknown', IsFullClosure: false }), ny511Feed)).toMatchObject({ type: 'ROADWORK', severity: 'UNKNOWN', severity_basis: 'NONE' });
    expect(mapNy511Event(nyEvent({ EventType: 'closures' }), ny511Feed)!.type).toBe('CLOSURE');
    // Unusable records are skipped, never guessed.
    expect(mapNy511Event(nyEvent({ Latitude: 0, Longitude: 0 }), ny511Feed)).toBeNull();
    expect(mapNy511Event(nyEvent({ EventType: 'winterDrivingIndex' }), ny511Feed)).toBeNull();
    expect(mapNy511Event(nyEvent({ LastUpdated: null, Reported: null }), ny511Feed)).toBeNull();
  });

  it('511NJ RSS (real feed sample): agency, road, direction, timestamp; severity not invented', () => {
    const feed = { ...ny511Feed, id: 'nj511', adapter: 'nj511-rss', attribution: 'Source: 511NJ', rightsId: 'nj511-rss' };
    const { items, skipped } = parseNj511Rss(readFileSync(join(fixtures, 'nj511-incidents-sample.xml'), 'utf8'), 'incidents', feed);
    expect(skipped).toBe(0);
    expect(items).toHaveLength(5);
    expect(items[0]).toMatchObject({
      type: 'INCIDENT',
      roadway: 'Garden State Parkway',
      direction: 'southbound',
      severity: 'UNKNOWN',
      source: { agency: 'NJ Turnpike Auth.', attribution: 'Source: 511NJ' },
      published_at: '2026-11-30T21:56:53.000Z',
      location: { lat: 40.2768545246, lng: -74.0819215941 },
    });
    expect(items[0]!.description).toMatch(/^Crash on Garden State Parkway express lanes southbound/);
    // Same title + point → same id on the next poll (no id in the feed).
    expect(parseNj511Rss(readFileSync(join(fixtures, 'nj511-incidents-sample.xml'), 'utf8'), 'incidents', feed).items[0]!.id).toBe(items[0]!.id);
  });

  it('511NJ entries sharing a title and point (seen live: several work windows at one spot) still get unique, stable ids', () => {
    const feed = { ...ny511Feed, id: 'nj511', adapter: 'nj511-rss', attribution: 'Source: 511NJ', rightsId: 'nj511-rss' };
    const item = (when: string) =>
      `<item><title>I-280 eastbound : Construction</title><description>NJDOT - STMC: Roadwork on I-280 Eastbound, ${when}, right shoulder</description><pubDate>Mon, 30 Nov 2026 17:00:11 -0500</pubDate><georss:point>40.8593215942383 -74.3777618408203</georss:point></item>`;
    const xml = (...whens: string[]) => `<rss><channel>${whens.map(item).join('')}</channel></rss>`;
    const a = parseNj511Rss(xml('Monday 05:00 PM thru 10:00 PM', 'Tuesday 09:00 AM thru 03:00 PM'), 'construction', feed).items.map((i) => [i.id, i.description] as const);
    expect(new Set(a.map(([id]) => id)).size).toBe(2);
    // Feed order doesn't matter: the same entries get the same ids.
    const b = parseNj511Rss(xml('Tuesday 09:00 AM thru 03:00 PM', 'Monday 05:00 PM thru 10:00 PM'), 'construction', feed).items.map((i) => [i.id, i.description] as const);
    expect(new Map(b)).toEqual(new Map(a));
  });
});

describe('acceptance: the 511NY worker never exceeds its rate limit, however many drivers ask', () => {
  it('500 simulated drivers hammering /traffic for 10 minutes → ≤ 10 upstream calls in any 60 s; requests never call the source', async () => {
    // Make the feed as eager as possible (poll every second) — the limiter must still hold.
    const { fetcher, calls } = ny511Fetcher(() => [nyEvent()]);
    const h = harness({ feeds: [{ ...ny511Feed, pollSeconds: 1 }], fetcher, config: { rateLimits: { perDevice: { traffic: 1_000_000 } } } });
    const stamps: number[] = [];
    const wrapped: Fetcher = async (url) => {
      stamps.push(h.now);
      return fetcher(url);
    };
    const poller = new TrafficPoller({ config: h.ctx.config, cache: h.ctx.cache, meter: h.ctx.meter, env: { NY511_API_KEY: 'k' }, fetcher: wrapped, now: () => new Date(h.now) });
    for (let s = 0; s < 600; s++) {
      await poller.tick();
      // Every 5 s, 500 drivers ask for traffic in their area (60,000 requests in all).
      if (s % 5 === 0) {
        const before = calls.length;
        await Promise.all(Array.from({ length: 500 }, (_, d) => h.app.inject({ url: `/traffic?bbox=-74.1,40.6,-73.9,40.8`, headers: { 'x-device-id': `driver-${d}` } })));
        expect(calls.length).toBe(before); // request handlers read the cache only
      }
      h.advance(1_000);
    }
    expect(stamps.length).toBeGreaterThan(50); // it did keep polling, at the limit
    for (const t of stamps) expect(stamps.filter((x) => x > t - 60_000 && x <= t).length).toBeLessThanOrEqual(10);
    expect(h.ctx.meter.snapshot().calls.feeds511).toBe(stamps.length); // every upstream call metered
  }, 120_000);

  it('a started worker keeps its process alive (an unref’d timer once let it exit after one poll)', () => {
    const h = harness();
    h.poller.start(60_000);
    const timer = (h.poller as unknown as { timer: NodeJS.Timeout | null }).timer;
    expect(timer?.hasRef()).toBe(true);
    h.poller.stop();
  });

  it('several worker processes still poll each source once (single-leader lock)', async () => {
    const { fetcher, calls } = ny511Fetcher(() => [nyEvent()]);
    const h = harness({ fetcher });
    const second = new TrafficPoller({ config: h.ctx.config, cache: h.ctx.cache, meter: new Meter(h.ctx.config.budgets), env: { NY511_API_KEY: 'k' }, fetcher, now: () => new Date(h.now) });
    const [a, b] = [await h.poller.tick(), await second.tick()];
    expect([a.leader, b.leader]).toEqual([true, false]);
    expect(calls).toHaveLength(1);
  });

  it('no key → the feed reports the problem; it is never called', async () => {
    const { fetcher, calls } = ny511Fetcher(() => []);
    const h = harness({ fetcher, env: {} });
    const p = new TrafficPoller({ config: h.ctx.config, cache: h.ctx.cache, meter: h.ctx.meter, env: {}, fetcher, now: () => new Date(h.now) });
    const r = await p.tick();
    expect(r.failed[0]!.error).toMatch(/NY511_API_KEY is not set/);
    expect(calls).toHaveLength(0);
  });

  it('a source whose rights are unverified is not polled in pilot/prod (511NJ RSS)', async () => {
    const fetcher = vi.fn<Fetcher>();
    const nj: FeedConfig = { ...ny511Feed, id: 'nj511', adapter: 'nj511-rss', rightsId: 'nj511-rss', options: { incidentsUrl: 'https://511nj.example.invalid/i' } };
    const config = loadConfig('pilot', { traffic: { feeds: [nj] } } as never, {});
    const cache = new MemoryCache(100);
    const p = new TrafficPoller({ config, cache, meter: new Meter(config.budgets), env: {}, fetcher, now: () => new Date(T0) });
    await p.tick();
    expect(fetcher).not.toHaveBeenCalled();
    const { TrafficService } = await import('../src/providers/traffic/service.js');
    const [status] = await new TrafficService(cache, config, () => new Date(T0)).feeds();
    expect(status).toMatchObject({ feed_id: 'nj511', status: 'DISABLED', last_error: expect.stringMatching(/rights/) });
  });
});

describe('acceptance: stale feeds and expired items disappear — never shown as current', () => {
  it('a feed that stops updating goes STALE in ops and its items expire out of every response', async () => {
    let fail = false;
    const fetcher: Fetcher = async () => (fail ? { status: 503, text: async () => '' } : { status: 200, text: async () => JSON.stringify([nyEvent()]) });
    const h = harness({ fetcher });
    await h.poller.tick();
    const fresh = TrafficResponseSchema.parse((await h.app.inject({ url: '/traffic?bbox=-74.1,40.6,-73.9,40.8' })).json());
    expect(fresh.items.map((i) => i.id)).toEqual(['ny511:NYSDOT-1001']);
    expect(fresh.items[0]!.published_at).toBe(new Date(T0 - 60_000).toISOString()); // source timestamp on every item
    expect(fresh.disclaimer).toMatch(/Posted signs and conditions in the field take precedence/);

    fail = true;
    for (let s = 0; s < h.ctx.config.traffic.feedStaleSeconds + 60; s += 60) {
      h.advance(60_000);
      await h.poller.tick();
    }
    const stale = TrafficResponseSchema.parse((await h.app.inject({ url: '/traffic?bbox=-74.1,40.6,-73.9,40.8' })).json());
    expect(stale.items).toEqual([]);
    expect(stale.feeds[0]).toMatchObject({ feed_id: 'ny511', status: 'STALE', last_error: '511NY answered HTTP 503' });
    const ops = (await h.app.inject({ url: '/traffic/feeds' })).json();
    expect(ops.feeds[0]).toMatchObject({ status: 'STALE', last_success_at: new Date(T0).toISOString() });
  });

  it('an item past its planned end disappears; a cleared item (gone from the feed) disappears', async () => {
    let events = [nyEvent({ ID: 'a', PlannedEndDate: T0 / 1000 + 120 }), nyEvent({ ID: 'b' })];
    const h = harness({ fetcher: async () => ({ status: 200, text: async () => JSON.stringify(events) }) });
    await h.poller.tick();
    const ids = async () => TrafficResponseSchema.parse((await h.app.inject({ url: '/traffic?bbox=-74.1,40.6,-73.9,40.8' })).json()).items.map((i) => i.id);
    expect(await ids()).toEqual(['ny511:a', 'ny511:b']);
    h.advance(121_000); // past a's planned end; feed still fresh (no poll yet)
    expect(await ids()).toEqual(['ny511:b']);
    events = []; // b cleared
    await h.poller.tick();
    expect(await ids()).toEqual([]);
  });
});

describe('acceptance: a severe incident on the active route → a validated reroute OFFER', () => {
  /** An engine that goes around excluded points (like Valhalla's exclude_locations). */
  function avoidingEngine(): RoutingProvider & { calls: ReturnType<typeof vi.fn> } {
    const base = engineWith(direct, detour);
    return {
      ...base,
      async route(req) {
        const all = await base.route(req);
        const blocked = (g: Array<readonly [number, number]>) => (req.exclude ?? []).some((p) => g.some(([x, y]) => Math.abs(x - p.lng) < 0.002 && Math.abs(y - p.lat) < 0.002));
        // Direct passes the incident between its two points: treat a straight segment through it as blocked.
        const viaIncident = (g: Array<readonly [number, number]>) => g === all[0]!.geometry && (req.exclude ?? []).length > 0;
        return all.filter((r) => !blocked(r.geometry) && !viaIncident(r.geometry));
      },
    };
  }

  it('the incident shows on the route corridor as severe; asking to avoid it returns a safety-validated detour that does avoid it', async () => {
    const engine = avoidingEngine();
    const h = harness({ fetcher: ny511Fetcher(() => [nyEvent()]).fetcher });
    h.ctx.providers.routing = engine;
    await h.poller.tick();
    const p = await createProfile(h.app);

    // Planning: the route through the crash carries it, marked severe.
    const planned = RouteResponseSchema.parse(
      (await h.app.inject({ method: 'POST', url: '/route', headers: auth(), payload: { origin, destination_coords: destination, truck_profile_id: p.id, departure_time: DEPARTURE } })).json(),
    );
    expect(planned.routes[0]!.traffic_on_route).toEqual([expect.objectContaining({ item: expect.objectContaining({ id: 'ny511:NYSDOT-1001' }), severe: true })]);

    // Navigating: the corridor ahead reports it as severe → the app offers a reroute.
    const ahead = TrafficCorridorResponseSchema.parse((await h.app.inject({ method: 'POST', url: '/traffic/corridor', payload: { geometry: direct, from_along_m: 0 } })).json());
    expect(ahead.on_route[0]).toMatchObject({ severe: true, item: { blocking: true } });

    // The offer: a reroute avoiding the item — through the SAME safety validation as any route.
    const offer = RouteResponseSchema.parse(
      (
        await h.app.inject({
          method: 'POST',
          url: '/route',
          headers: auth(),
          payload: { origin, destination_coords: destination, truck_profile_id: p.id, departure_time: DEPARTURE, reason: 'reroute', avoid_traffic: ['ny511:NYSDOT-1001'] },
        })
      ).json(),
    );
    expect(engine.calls.mock.calls.at(-1)![0].exclude).toEqual([onDirect]);
    expect(offer.avoided_traffic).toEqual(['ny511:NYSDOT-1001']);
    expect(offer.routes).toHaveLength(1);
    expect(offer.routes[0]!.traffic_on_route).toEqual([]);
    expect(offer.routes[0]!.safety_result.status).not.toBe('REJECT');
    expect((await h.ctx.validations.byRoute(offer.routes[0]!.route_id))[0]).toMatchObject({ reason: 'reroute' });
  });

  it('a detour the safety layer rejects is never offered: "no verified safe route", the driver keeps their route', async () => {
    const engine = avoidingEngine();
    const lowBridge = hazard({ id: 'bridge-on-detour', type: 'LOW_CLEARANCE', value: 3.5, location: { lng: -73.99, lat: 40.705 } });
    const h = harness({ fetcher: ny511Fetcher(() => [nyEvent()]).fetcher });
    h.ctx.providers.routing = engine;
    h.ctx.data.restrictions = (await import('../src/safety/dataset.js')).RestrictionDatasets.of(
      (await import('../src/safety/dataset.js')).datasetOf([lowBridge], 'tr-1', h.ctx.config.safety),
    );
    await h.poller.tick();
    const p = await createProfile(h.app);
    const offer = RouteResponseSchema.parse(
      (
        await h.app.inject({
          method: 'POST',
          url: '/route',
          headers: auth(),
          payload: { origin, destination_coords: destination, truck_profile_id: p.id, departure_time: DEPARTURE, reason: 'reroute', avoid_traffic: ['ny511:NYSDOT-1001'] },
        })
      ).json(),
    );
    expect(offer.outcome).toBe('NO_VERIFIED_SAFE_ROUTE');
    expect(offer.blocking_hazards.map((b) => b.hazard_id)).toEqual(['bridge-on-detour']);
  });

  it('an item that has cleared or gone stale is not passed to the engine', async () => {
    const engine = engineWith(direct);
    const { app, ctx } = testApp({ providers: { routing: engine } });
    const p = await createProfile(app);
    const r = RouteResponseSchema.parse(
      (await app.inject({ method: 'POST', url: '/route', headers: auth(), payload: { origin, destination_coords: destination, truck_profile_id: p.id, departure_time: DEPARTURE, avoid_traffic: ['ny511:gone'] } })).json(),
    );
    expect(r.avoided_traffic).toEqual([]);
    expect(engine.calls.mock.calls[0]![0].exclude).toEqual([]);
    expect(ctx).toBeTruthy();
  });

  it('only severe items (blocking, or at/above traffic.reroute.minSeverity) trigger an offer', async () => {
    const h = harness({ fetcher: ny511Fetcher(() => [nyEvent({ ID: 'minor', Severity: 'Minor', IsFullClosure: false }), nyEvent({ ID: 'major', Severity: 'Major', IsFullClosure: false, Latitude: 40.702 })]).fetcher });
    await h.poller.tick();
    const ahead = TrafficCorridorResponseSchema.parse((await h.app.inject({ method: 'POST', url: '/traffic/corridor', payload: { geometry: direct } })).json());
    expect(ahead.on_route.map((o) => [o.item.id, o.severe])).toEqual([
      ['ny511:major', true],
      ['ny511:minor', false],
    ]);
  });
});

describe('acceptance: a new state is its own adapter file + a config entry', () => {
  it('a mock state adapter loads from its own file via config, is polled within its limit, and its items are served', async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({ status: 200, text: async () => JSON.stringify([{ ref: 'wa-1', lat: 40.705, lon: -74.0, what: 'Collision blocking right lane', updated: new Date(T0 - 30_000).toISOString() }]) }));
    const stateFeed: FeedConfig = {
      id: 'mockstate',
      adapter: 'mock-state',
      name: 'Mock State DOT',
      attribution: 'Source: Mock State DOT',
      enabled: true,
      pollSeconds: 60,
      rateLimit: { calls: 5, perSeconds: 60 },
      rightsId: 'osm',
      options: { module: 'services/api/test/fixtures/traffic-adapters/mock-state.ts', url: 'https://state.example.invalid/feed' },
    };
    const h = harness({ feeds: [stateFeed], fetcher });
    await h.poller.tick();
    expect(fetcher).toHaveBeenCalledWith('https://state.example.invalid/feed');
    const body = TrafficResponseSchema.parse((await h.app.inject({ url: '/traffic?bbox=-74.1,40.6,-73.9,40.8' })).json());
    expect(body.items).toEqual([expect.objectContaining({ id: 'mockstate:wa-1', source: expect.objectContaining({ attribution: 'Source: Mock State DOT' }) })]);
    expect(body.feeds[0]).toMatchObject({ feed_id: 'mockstate', status: 'OK', provides: ['incidents'] });
  });

  it('an adapter that does not exist fails that feed only (reported), not the worker', async () => {
    const h = harness({ feeds: [{ ...ny511Feed, id: 'nope', adapter: 'no-such-state' }, ny511Feed] });
    const r = await h.poller.tick();
    expect(r.polled).toEqual(['ny511']);
    const feeds = (await h.app.inject({ url: '/traffic/feeds' })).json().feeds;
    expect(feeds[0]).toMatchObject({ feed_id: 'nope', status: 'DISABLED', last_error: expect.stringMatching(/could not be loaded/) });
  });
});

describe('ops visibility', () => {
  it('/traffic/feeds is ops-only outside dev/test', async () => {
    const { app } = testApp({ config: { environment: 'pilot' } as never, env: { OPS_TOKEN: 's' } });
    expect((await app.inject({ url: '/traffic/feeds' })).statusCode).toBe(401);
  });
});
