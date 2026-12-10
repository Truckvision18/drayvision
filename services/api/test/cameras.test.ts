import { CameraCorridorResponseSchema, CamerasResponseSchema, CameraStillSchema, type CameraStill } from '@drayvision/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type AppConfig } from '../config/index.js';
import { MemoryCache } from '../src/cache/cache.js';
import { Meter } from '../src/cache/meter.js';
import { httpStill } from '../src/providers/cameras/adapters/http-still.js';
import { CameraService } from '../src/providers/cameras/service.js';
import type { ImageFetcher } from '../src/providers/cameras/types.js';
import { setMockTraffic } from '../src/providers/traffic/adapters/mock.js';
import { TrafficPoller } from '../src/providers/traffic/poller.js';
import {
  CameraRegistry,
  decideCamera,
  loadCameraRegistry,
  PRODUCTION_CAMERA_REGISTRY_FILES,
  registryProblems,
  type CameraRegistryEntry,
  type CameraRegistryFile,
} from '../src/rights/cameras.js';
import { PROD_BUDGET, testApp } from './helpers.js';

/**
 * Phase 8 acceptance (API side): rights registry first, cameras second; LINK_ONLY is a link-out
 * with no image; every image ships with its timestamp; device load never raises source polling.
 */

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
const ROUTE: Array<[number, number]> = [
  [-74.0, 40.7],
  [-74.0, 40.72],
];
const RULES = { environment: 'test', minRefreshIntervalSeconds: 30 };

/** A camera source that would serve ANY url — so "not fetched" is the registry's doing, not the source's. */
function permissiveSource(lastModified: () => string | null = () => null) {
  const calls: string[] = [];
  const fetchImage: ImageFetcher = async (url) => {
    calls.push(url);
    return { status: 200, contentType: 'image/jpeg', lastModified: lastModified(), body: JPEG };
  };
  return { calls, fetchImage };
}

afterEach(() => setMockTraffic(null));

describe('rights registry first, cameras second', () => {
  it('the production registry loads under pilot rules: three sources, all LINK_ONLY by default, no mock cameras', () => {
    const reg = loadCameraRegistry(PRODUCTION_CAMERA_REGISTRY_FILES, { environment: 'pilot', minRefreshIntervalSeconds: 30 });
    expect([...reg.sources.keys()]).toEqual(['ny511', 'njdot', 'port-approach']);
    for (const s of reg.sources.values()) {
      expect(s.default_rights_status, s.id).toBe('LINK_ONLY');
      expect(s.mock).toBe(false);
    }
    expect(reg.entries.filter((c) => c.rights_status === 'AUTHORIZED_EMBED')).toEqual([]);
  });

  it('pilot / prod refuse to load mock cameras', () => {
    expect(() => loadCameraRegistry(['data/cameras/registry.dev.json'], { environment: 'pilot', minRefreshIntervalSeconds: 30 })).toThrow(/mock source "mock" may not be loaded in pilot/);
    expect(loadConfig('pilot', {}, {}).cameras.registryFiles).toEqual(PRODUCTION_CAMERA_REGISTRY_FILES);
    expect(loadConfig('prod', PROD_BUDGET, {}).cameras.registryFiles).toEqual(PRODUCTION_CAMERA_REGISTRY_FILES);
  });

  it('enforces the evidence rules at load: AUTHORIZED_EMBED needs who + terms + an image source; LINK_ONLY needs its official page and no image', () => {
    const base = loadCameraRegistry(['services/api/test/fixtures/cameras/registry.json'], RULES);
    const file = (cameras: CameraRegistryEntry[]): CameraRegistryFile => ({ version: 'x', sources: [...base.sources.values()], cameras });
    const embed = base.get('fixture-dot:cam-http')!;
    const link = base.get('fixture-link:cam-link')!;
    const problems = registryProblems(
      [
        {
          path: 'inline',
          data: file([
            { ...embed, camera_id: 'fixture-dot:no-who', rights_evidence: { ...embed.rights_evidence, authorized_by: null } },
            { ...embed, camera_id: 'fixture-dot:no-terms', rights_evidence: { ...embed.rights_evidence, terms_url: null, agreement_ref: null } },
            { ...embed, camera_id: 'fixture-dot:no-image', image: null },
            { ...embed, camera_id: 'fixture-dot:plain-http', image: { adapter: 'http-still', url: 'http://cams.fixture.test/x.jpg' } },
            { ...link, camera_id: 'fixture-link:no-page', official_page_url: null },
            { ...link, camera_id: 'fixture-link:has-image', image: { adapter: 'http-still', url: 'https://cams.fixture.test/y.jpg' } },
            { ...embed, camera_id: 'fixture-dot:too-fast', refresh_interval_s: 5 },
            { ...embed, camera_id: 'nobody:cam', source: 'nobody' },
            { ...embed, camera_id: 'fixture-link:wrong-prefix' },
          ]),
        },
      ],
      RULES,
    );
    expect(problems.join('\n')).toMatchInlineSnapshot(`
      "inline: camera "fixture-dot:no-who": AUTHORIZED_EMBED needs rights_evidence.authorized_by
      inline: camera "fixture-dot:no-terms": AUTHORIZED_EMBED needs rights_evidence.terms_url or agreement_ref
      inline: camera "fixture-dot:no-image": AUTHORIZED_EMBED needs an image source
      inline: camera "fixture-dot:plain-http": image.url must be an https URL
      inline: camera "fixture-link:no-page": LINK_ONLY needs official_page_url (the link-out IS the feature)
      inline: camera "fixture-link:has-image": LINK_ONLY must not have an image source — we never fetch what we may not show
      inline: camera "fixture-dot:too-fast": refresh_interval_s 5 is below the floor of 30 s
      inline: camera "nobody:cam" names unknown source "nobody"
      inline: camera "fixture-link:wrong-prefix" must be "<source>:<id>" (source "fixture-dot")"
    `);
  });

  it('an UNREGISTERED camera cannot be served by the API — not listed, not fetched, 404 — even when its source would serve it', async () => {
    const src = permissiveSource();
    const { app, ctx } = testApp({ fetchImage: src.fetchImage });
    const world = '-180,-90,180,90';

    const listed = CamerasResponseSchema.parse((await app.inject({ url: `/cameras?bbox=${world}` })).json()).cameras.map((c) => c.id);
    expect(listed.sort()).toEqual(['fixture-dot:cam-http', 'fixture-link:cam-link', 'mock:far-away', 'mock:north-a', 'mock:south-b']);
    for (const id of listed) expect(ctx.cameras.decide(id).kind).not.toBe('NOT_REGISTERED');

    // A camera the source has (it would serve any URL) but the registry doesn't: refused.
    for (const id of ['fixture-dot:cam-unlisted', 'mock:not-in-registry', '../etc/passwd', 'fixture-dot:cam-http.jpg']) {
      const res = await app.inject({ url: `/cameras/${encodeURIComponent(id)}/still` });
      expect(res.statusCode, id).toBe(404);
      expect(res.json()).toMatchObject({ error: 'CAMERA_NOT_REGISTERED' });
    }
    // The old raw image endpoint (an image without its timestamp) is gone.
    expect((await app.inject({ url: '/cameras/fixture-dot%3Acam-http/image' })).statusCode).toBe(404);

    // Registered DO_NOT_USE: never served either.
    const banned = await app.inject({ url: '/cameras/fixture-link%3Acam-banned/still' });
    expect(banned.statusCode).toBe(451);
    expect(banned.json()).toMatchObject({ error: 'RIGHTS_DENIED' });
    expect(listed).not.toContain('fixture-link:cam-banned');

    expect(src.calls).toEqual([]); // the source was never asked for anything
    expect(ctx.cameras.fetchLog).toEqual([]);
  });

  it('a source switched off by ops vanishes everywhere at once (no registry edit needed)', async () => {
    const src = permissiveSource();
    const { app } = testApp({ fetchImage: src.fetchImage, config: { cameras: { disabledSources: ['fixture-dot'] } } });
    const listed = (await app.inject({ url: '/cameras?bbox=-180,-90,180,90' })).json().cameras.map((c: { id: string }) => c.id);
    expect(listed).not.toContain('fixture-dot:cam-http');
    expect((await app.inject({ url: '/cameras/fixture-dot%3Acam-http/still' })).statusCode).toBe(451);
    expect(src.calls).toEqual([]);
  });

  it('only the gate can make an embeddable camera (type-level): a raw registry entry is refused by the image adapter', () => {
    const reg = loadCameraRegistry(['services/api/test/fixtures/cameras/registry.json'], RULES);
    const raw = reg.get('fixture-dot:cam-http')!;
    const neverCalled = () =>
      // @ts-expect-error — fetchStill takes an AuthorizedEmbedCamera, which only decideCamera produces
      httpStill.fetchStill(raw, { fetch: permissiveSource().fetchImage, now: () => new Date(), timeoutMs: 1, maxBytes: 1 });
    expect(typeof neverCalled).toBe('function');
    expect(decideCamera(reg, 'fixture-dot:cam-http', { disabledSources: [] }).kind).toBe('EMBED');
    expect(decideCamera(reg, 'fixture-link:cam-link', { disabledSources: [] }).kind).toBe('LINK_ONLY');
    expect(decideCamera(reg, 'fixture-link:cam-banned', { disabledSources: [] }).kind).toBe('DO_NOT_USE');
    expect(decideCamera(reg, 'fixture-dot:nope', { disabledSources: [] }).kind).toBe('NOT_REGISTERED');
  });
});

describe('LINK_ONLY: name, location, last-known conditions and the official page — never an image', () => {
  it('lists the link-out with no still URL, refuses its image, and never contacts the source', async () => {
    const src = permissiveSource();
    const { app, ctx } = testApp({ fetchImage: src.fetchImage });
    // A reported incident 50 m from the link-only camera (from the rights-cleared traffic feed).
    setMockTraffic([
      {
        source_id: 'tunnel-crash',
        type: 'INCIDENT',
        location: { lng: -73.9995, lat: 40.7114 },
        severity: 'MAJOR',
        blocking: true,
        severity_basis: 'SOURCE',
        description: 'Crash in Fixture Tunnel, all lanes blocked',
        roadway: 'Fixture Tunnel',
        direction: 'Eastbound',
        lanes: 'all lanes',
        published_at: '2026-11-06T11:55:00.000Z',
        starts_at: null,
        expires_at: null,
      },
    ]);
    await new TrafficPoller({ config: ctx.config, cache: ctx.cache, meter: ctx.meter, env: {}, fetcher: async () => ({ status: 200, text: async () => '' }), now: () => ctx.now() }).tick();

    const cams = CamerasResponseSchema.parse((await app.inject({ url: '/cameras?bbox=-74.01,40.69,-73.99,40.73' })).json()).cameras;
    const link = cams.find((c) => c.id === 'fixture-link:cam-link')!;
    expect(link).toEqual({
      id: 'fixture-link:cam-link',
      name: 'Fixture tunnel',
      kind: 'TUNNEL',
      category: 'HIGHWAY_BRIDGE_TUNNEL',
      location: { lng: -73.9995, lat: 40.711 },
      roadway: 'Fixture Tunnel',
      direction: null,
      heading_deg: null,
      source: { id: 'fixture-link', name: 'Fixture link-only cameras', operator: 'Fixture Turnpike', attribution: 'Source: Fixture Turnpike' },
      condition: { summary: 'Crash in Fixture Tunnel, all lanes blocked', as_of: '2026-11-06T11:55:00.000Z', attribution: 'Mock data', more: 0 },
      display: 'LINK_ONLY',
      official_page_url: 'https://cams.fixture.test/pages/cam-link',
    });
    expect(link).not.toHaveProperty('still_url');

    const res = await app.inject({ url: '/cameras/fixture-link%3Acam-link/still' });
    expect(res.statusCode).toBe(451);
    expect(res.json()).toMatchObject({ error: 'CAMERA_LINK_ONLY' });
    expect(src.calls).toEqual([]);

    // No report nearby → no condition (we never claim "all clear" from silence).
    expect(cams.find((c) => c.id === 'mock:south-b')!.condition).toBeNull();
  });
});

describe('every image ships with its timestamp', () => {
  it("CAPTURED: the source's own time (Last-Modified) travels with the image", async () => {
    const src = permissiveSource(() => 'Fri, 06 Nov 2026 11:59:30 GMT');
    const { app } = testApp({ fetchImage: src.fetchImage });
    const res = await app.inject({ url: '/cameras/fixture-dot%3Acam-http/still' });
    expect(res.headers['cache-control']).toBe('no-store');
    const still = CameraStillSchema.parse(res.json());
    expect(still).toMatchObject({ status: 'OK', camera_id: 'fixture-dot:cam-http', timestamp: '2026-11-06T11:59:30.000Z', timestamp_kind: 'CAPTURED', attribution: 'Source: Fixture DOT' });
    expect(Buffer.from((still as Extract<CameraStill, { status: 'OK' }>).image.data_base64, 'base64')).toEqual(JPEG);
    expect(src.calls).toEqual(['https://cams.fixture.test/cam-http.jpg']);
  });

  it('RETRIEVED: no source time → the time our server fetched it, labelled as such', async () => {
    const { app } = testApp({ fetchImage: permissiveSource(() => null).fetchImage });
    const still = (await app.inject({ url: '/cameras/fixture-dot%3Acam-http/still' })).json();
    expect(still.status).toBe('OK');
    expect(still.timestamp_kind).toBe('RETRIEVED');
    expect(still.timestamp).toBe(still.retrieved_at);
  });

  it('a still without a timestamp cannot even be expressed (schema), so the route cannot send one', () => {
    const ok = { status: 'OK', camera_id: 'c', image: { content_type: 'image/jpeg', data_base64: 'AA==' }, timestamp_kind: 'RETRIEVED', retrieved_at: '2026-11-06T12:00:00.000Z', attribution: 'x', next_refresh_at: '2026-11-06T12:00:30.000Z' };
    expect(CameraStillSchema.safeParse(ok).success).toBe(false);
    expect(CameraStillSchema.safeParse({ ...ok, timestamp: 'yesterday' }).success).toBe(false);
    expect(CameraStillSchema.safeParse({ ...ok, timestamp: '2026-11-06T12:00:00.000Z' }).success).toBe(true);
  });

  it('an out-of-date image is not shipped (STALE, no image); a source clock ahead of ours is not trusted', async () => {
    const stale = testApp({ fetchImage: permissiveSource(() => 'Fri, 06 Nov 2026 10:00:00 GMT').fetchImage });
    const s = (await stale.app.inject({ url: '/cameras/fixture-dot%3Acam-http/still' })).json();
    expect(s).toEqual({ status: 'STALE', camera_id: 'fixture-dot:cam-http', last_timestamp: '2026-11-06T10:00:00.000Z', message: expect.stringMatching(/out of date/) });

    const ahead = testApp({ fetchImage: permissiveSource(() => 'Fri, 06 Nov 2026 13:00:00 GMT').fetchImage });
    expect((await ahead.app.inject({ url: '/cameras/fixture-dot%3Acam-http/still' })).json()).toMatchObject({ status: 'OK', timestamp_kind: 'RETRIEVED' });
  });

  it('source down → UNAVAILABLE (no image); non-images and oversize images are refused', async () => {
    const down: ImageFetcher = async () => ({ status: 503, contentType: 'text/html', lastModified: null, body: Buffer.from('<html>') });
    const a = testApp({ fetchImage: down });
    expect((await a.app.inject({ url: '/cameras/fixture-dot%3Acam-http/still' })).json()).toEqual({
      status: 'UNAVAILABLE',
      camera_id: 'fixture-dot:cam-http',
      message: 'No current image from this camera right now.',
      retry_after_s: 30,
    });
    const html: ImageFetcher = async () => ({ status: 200, contentType: 'text/html', lastModified: null, body: Buffer.from('<html>') });
    expect((await testApp({ fetchImage: html }).app.inject({ url: '/cameras/fixture-dot%3Acam-http/still' })).json().status).toBe('UNAVAILABLE');
    const huge: ImageFetcher = async () => ({ status: 200, contentType: 'image/jpeg', lastModified: null, body: Buffer.alloc(10) });
    expect((await testApp({ fetchImage: huge, config: { cameras: { maxImageBytes: 5 } } }).app.inject({ url: '/cameras/fixture-dot%3Acam-http/still' })).json().status).toBe('UNAVAILABLE');
  });
});

describe('planning view: cameras along the route corridor, nearest-first', () => {
  it('returns registered cameras within the buffer, ahead of the truck, in route order, pointing at OUR still endpoint', async () => {
    const { app } = testApp();
    const body = CameraCorridorResponseSchema.parse(
      (await app.inject({ method: 'POST', url: '/cameras/corridor', headers: { host: '10.0.2.2:8080' }, payload: { geometry: ROUTE } })).json(),
    );
    expect(body.registry_version).toBe('test-cameras-1');
    expect(body.cameras.map((c) => c.camera.id)).toEqual(['mock:south-b', 'fixture-dot:cam-http', 'fixture-link:cam-link', 'mock:north-a']);
    const along = body.cameras.map((c) => c.distance_along_route_m);
    expect(along).toEqual([...along].sort((a, b) => a - b));
    expect(body.cameras[0]!.camera).toMatchObject({ display: 'EMBED', still_url: 'http://10.0.2.2:8080/cameras/mock%3Asouth-b/still', refresh_interval_s: 60, category: 'INTERCHANGE_BOTTLENECK', direction: 'Northbound' });

    const ahead = (await app.inject({ method: 'POST', url: '/cameras/corridor', payload: { geometry: ROUTE, from_along_m: 800 } })).json();
    expect(ahead.cameras.map((c: { camera: { id: string } }) => c.camera.id)).toEqual(['fixture-dot:cam-http', 'fixture-link:cam-link', 'mock:north-a']);
  });

  it('the registry endpoint is ops-only outside dev/test, and a pilot serves the production registry', async () => {
    const { app } = testApp({ config: { environment: 'pilot' } as never, env: { OPS_TOKEN: 's' } });
    expect((await app.inject({ url: '/cameras/registry' })).statusCode).toBe(401);
    const reg = (await app.inject({ url: '/cameras/registry', headers: { 'x-ops-token': 's' } })).json();
    expect(reg.version).toBe('2026-12-02.1');
    expect(reg.sources.map((s: { id: string }) => s.id)).toEqual(['ny511', 'njdot', 'port-approach']);
    expect((await app.inject({ url: '/cameras?bbox=-180,-90,180,90' })).json().cameras).toEqual([]);
  });

  it('health reports the camera registry version; ops can see every decision', async () => {
    const { app } = testApp();
    expect((await app.inject({ url: '/health' })).json().data_versions.camera_registry).toBe('test-cameras-1');
    const reg = (await app.inject({ url: '/cameras/registry' })).json();
    expect(reg.decisions).toContainEqual({ camera_id: 'fixture-link:cam-banned', rights_status: 'DO_NOT_USE', serving: 'DO_NOT_USE' });
    expect(reg.decisions).toContainEqual({ camera_id: 'fixture-link:cam-link', rights_status: 'LINK_ONLY', serving: 'LINK_ONLY' });
  });
});

/** A camera service on a fake clock (cache expiry follows it), with N API instances sharing one cache. */
function harness(opts: { instances?: number; registry?: CameraRegistry; config?: AppConfig } = {}) {
  let now = Date.UTC(2026, 10, 6, 12, 0, 0);
  const config = opts.config ?? loadConfig('test', {}, {});
  const registry = opts.registry ?? loadCameraRegistry(config.cameras.registryFiles, RULES);
  const cache = new MemoryCache(10_000, () => now);
  const meter = new Meter(config.budgets);
  const upstream: Array<{ url: string; at: number }> = [];
  const fetchImage: ImageFetcher = async (url) => {
    upstream.push({ url, at: now });
    return { status: 200, contentType: 'image/jpeg', lastModified: new Date(now).toUTCString(), body: JPEG };
  };
  const services = Array.from(
    { length: opts.instances ?? 1 },
    () => new CameraService({ config, registry, cache, meter, traffic: { current: async () => ({ items: [], speeds: [], feeds: [] }) }, fetchImage, now: () => new Date(now) }),
  );
  /** Every source fetch, whichever instance made it, per camera. */
  const fetchesPerCamera = () => {
    const counts: Record<string, number> = {};
    for (const s of services) for (const f of s.fetchLog) counts[f.camera] = (counts[f.camera] ?? 0) + 1;
    return counts;
  };
  return {
    services,
    upstream,
    meter,
    fetchesPerCamera,
    advance: (ms: number) => void (now += ms),
    get now() {
      return now;
    },
  };
}

const EMBEDDED = ['mock:south-b', 'fixture-dot:cam-http', 'mock:north-a', 'mock:far-away'];

/** `devices` phones each asking for every embedded camera every `everyS` seconds, for `minutes`. */
async function load(h: ReturnType<typeof harness>, devices: number, minutes: number, everyS = 5): Promise<CameraStill[]> {
  const seen: CameraStill[] = [];
  for (let t = 0; t < minutes * 60; t += everyS) {
    const asks: Array<Promise<CameraStill>> = [];
    for (let d = 0; d < devices; d++) for (const id of EMBEDDED) asks.push(h.services[d % h.services.length]!.still(id));
    seen.push(...(await Promise.all(asks)));
    h.advance(everyS * 1000);
  }
  return seen;
}

describe('device load never raises the source polling rate', () => {
  it('1 device or 300 devices: the SAME number of source fetches — one per camera per refresh interval', async () => {
    const one = harness();
    const many = harness();
    await load(one, 1, 10);
    const stills = await load(many, 300, 10);
    expect(stills.every((s) => s.status === 'OK')).toBe(true);
    // 10 minutes: refresh 30 s → 20 fetches, 60 s → 10, 120 s → 5. Identical under 300× the load.
    const expected = { 'mock:south-b': 10, 'fixture-dot:cam-http': 20, 'mock:north-a': 20, 'mock:far-away': 5 };
    expect(one.fetchesPerCamera()).toEqual(expected);
    expect(many.fetchesPerCamera()).toEqual(expected);
    expect(many.upstream.length).toBe(one.upstream.length);
    // Everything else was served from our cache.
    expect(many.meter.snapshot().cacheHits.cameras).toBeGreaterThan(300 * 4 * 100);
  });

  it('a cold-cache burst of 1,000 simultaneous requests makes ONE fetch per camera', async () => {
    const h = harness();
    await Promise.all(Array.from({ length: 1000 }, (_, i) => h.services[0]!.still(EMBEDDED[i % EMBEDDED.length]!)));
    expect(h.fetchesPerCamera()).toEqual({ 'mock:south-b': 1, 'fixture-dot:cam-http': 1, 'mock:north-a': 1, 'mock:far-away': 1 });
  });

  it('several API instances share one lease per camera: still one fetch per refresh interval in total', async () => {
    const h = harness({ instances: 3 });
    await load(h, 60, 5);
    expect(h.fetchesPerCamera()).toEqual({ 'mock:south-b': 5, 'fixture-dot:cam-http': 10, 'mock:north-a': 10, 'mock:far-away': 3 });
  });

  it("a source's published request limit holds across all of its cameras", async () => {
    const base = loadCameraRegistry(['services/api/test/fixtures/cameras/registry.json'], RULES);
    const cam = base.get('fixture-dot:cam-http')!;
    const registry = new CameraRegistry(
      [{ path: 'inline', data: { version: 'rl', sources: [base.sources.get('fixture-dot')!], cameras: ['a', 'b', 'c'].map((x) => ({ ...cam, camera_id: `fixture-dot:${x}` })) } }],
      RULES,
    );
    const h = harness({ registry }); // fixture-dot: 2 calls per 60 s
    const ask = () => Promise.all(['a', 'b', 'c'].map((x) => h.services[0]!.still(`fixture-dot:${x}`)));
    const first = await ask();
    expect(first.map((s) => s.status).sort()).toEqual(['OK', 'OK', 'UNAVAILABLE']);
    expect(h.upstream.length).toBe(2);
    h.advance(30_000);
    await ask();
    expect(h.upstream.length).toBe(2); // still inside the 60 s window
    h.advance(30_000);
    await ask();
    expect(h.upstream.length).toBe(4);
    // Over any 60-second window: never more than 2.
    for (const f of h.upstream) expect(h.upstream.filter((g) => g.at >= f.at && g.at < f.at + 60_000).length).toBeLessThanOrEqual(2);
  });

  it('every source fetch is metered', async () => {
    const h = harness();
    await load(h, 5, 1);
    expect(h.meter.snapshot().calls.cameras).toBe(h.services[0]!.fetchLog.length);
    expect(h.upstream.length).toBe(h.services[0]!.fetchLog.filter((f) => !f.camera.startsWith('mock:')).length);
  });
});

describe('budget hard stop', () => {
  it('serves the last good image (with its own time) instead of calling the source', async () => {
    const config = loadConfig('test', { budgets: { monthlyUsd: { cameras: 0.8 }, unitCostUsd: { cameras: 1 } } }, {});
    const h = harness({ config });
    expect((await h.services[0]!.still('mock:north-a')).status).toBe('OK'); // 1 call = 125 % of budget = the hard stop
    h.advance(31_000);
    const again = await h.services[0]!.still('mock:north-a');
    expect(again).toMatchObject({ status: 'OK', timestamp: new Date(h.now - 31_000).toISOString() });
    expect(h.fetchesPerCamera()['mock:north-a']).toBe(1);
  });
});

vi.setConfig({ testTimeout: 30_000 });
