import {
  DestinationPreviewSchema,
  DestinationResolveResponseSchema,
  NO_DATA_WONT_GUESS,
  NOT_VERIFIED_NAVIGATING_TO_ADDRESS,
  RouteResponseSchema,
  haversineM,
  type Facility,
  type LngLat,
} from '@drayvision/shared';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config/index.js';
import { mockRouting } from '../src/providers/mock.js';
import {
  GoogleStreetViewImagery,
  MapillaryImagery,
  MockImagery,
  createImagery,
  mockStreetImage,
  type HttpGet,
  type HttpResponse,
  type ImageryProvider,
  type StreetLevelImage,
} from '../src/providers/imagery/index.js';
import { DEPARTURE, auth, createProfile, facility, noEntranceFacility, origin, testApp } from './helpers.js';

/** Phase 9 acceptance: Destination Preview & Know Before You Go (server side). */

const NOW = Date.UTC(2026, 10, 6, 12, 0, 0);
const ADDRESS_POINT: LngLat = { lng: -74.105, lat: 40.672 }; // the street address — NOT the truck gate
const ENTRANCE = facility.truck_entrances[0]!.coords; // { lng: -74.1, lat: 40.67 }

/** fac-1 with its street-address point on file, ~450 m from the verified truck entrance. */
const terminal: Facility = { ...facility, address_location: ADDRESS_POINT, parking: { coords: null, description: 'Overnight parking on Corbin St lot B' } };
/** A warehouse whose only entrance is UNVERIFIED: navigation goes to the address and says so. */
const unverified: Facility = {
  ...facility,
  id: 'fac-3',
  name: 'Harbor Logistics Warehouse',
  kind: 'WAREHOUSE',
  street_address: '200 Port St, Newark, NJ',
  address_location: { lng: -74.15, lat: 40.69 },
  truck_entrances: [
    { id: 'fac-3-dock-road', coords: { lng: -74.151, lat: 40.6905 }, street: 'Dock Rd', is_primary: true, verified_by: null, verified_at: null, source: 'UNVERIFIED', notes: null, last_confirmed_at: null, review: null, contribution_id: null, decayed_at: null },
  ],
  verification_state: 'UNVERIFIED',
};
const FACILITIES = [terminal, noEntranceFacility, unverified];

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const json = (v: unknown, status = 200): HttpResponse => ({ status, contentType: 'application/json', body: Buffer.from(JSON.stringify(v)) });
const image = (): HttpResponse => ({ status: 200, contentType: 'image/jpeg', body: png });

/** A Mapillary image `northM` north of `at`, captured `capturedMs`. */
function mlyImage(at: LngLat, opts: { id?: string; northM?: number; capturedMs?: number; creator?: string } = {}) {
  return {
    id: opts.id ?? 'mly-1',
    computed_geometry: { type: 'Point', coordinates: [at.lng, at.lat + (opts.northM ?? 8) / 111_320] },
    captured_at: opts.capturedMs ?? Date.UTC(2026, 4, 2, 14, 30),
    computed_compass_angle: 92.5,
    thumb_1024_url: `https://cdn.example.test/thumb/${opts.id ?? 'mly-1'}.jpg`,
    creator: { username: opts.creator ?? 'portdriver' },
  };
}

/** Fake HTTP for the real adapters: Mapillary search/entity/CDN + Google metadata/image. Records every request. */
function fakeHttp(opts: { mapillary?: unknown[] | 'fail'; google?: 'OK' | 'ZERO_RESULTS' } = {}) {
  const log: Array<{ url: string; headers: Record<string, string> }> = [];
  const http: HttpGet = async (url, o) => {
    log.push({ url, headers: o.headers ?? {} });
    const u = new URL(url);
    if (u.host === 'graph.mapillary.com' && u.pathname === '/images') {
      return opts.mapillary === 'fail' ? json({ error: { message: 'down' } }, 500) : json({ data: opts.mapillary ?? [] });
    }
    if (u.host === 'graph.mapillary.com') return json({ thumb_1024_url: `https://cdn.example.test/thumb${u.pathname}.jpg` });
    if (u.host === 'cdn.example.test') return image();
    if (u.pathname === '/maps/api/streetview/metadata') {
      return opts.google === 'ZERO_RESULTS'
        ? json({ status: 'ZERO_RESULTS' })
        : json({ status: 'OK', pano_id: 'pano-abc', date: '2019-07', location: { lat: ENTRANCE.lat + 0.0002, lng: ENTRANCE.lng }, copyright: '© Google' });
    }
    if (u.pathname === '/maps/api/streetview') return image();
    throw new Error(`unexpected request ${url}`);
  };
  return { http, log };
}

/** The real adapters (Mapillary primary + Google fallback) on fake HTTP. */
function realImagery(opts: Parameters<typeof fakeHttp>[0] = {}) {
  const config = loadConfig('test', {}, {});
  const { http, log } = fakeHttp(opts);
  const common = { timeoutMs: 1_000, maxImageBytes: 1_000_000 };
  const primary = new MapillaryImagery('mly-token', http, { ...common, baseUrl: config.imagery.mapillary.baseUrl, limit: 5 });
  const fallback = new GoogleStreetViewImagery('g-key', http, { ...common, baseUrl: config.imagery.google.baseUrl, size: '640x400', fovDeg: 90 });
  const googleSearch = vi.spyOn(fallback, 'getStreetLevel');
  return { imagery: { primary, fallback }, log, googleSearch };
}

function app(imagery: { primary: ImageryProvider; fallback: ImageryProvider | null }, extra: Parameters<typeof testApp>[0] = {}) {
  // The real rights entries (mapillary / google-imagery) are unverified: allowed in test like dev.
  return testApp({ facilities: FACILITIES, ...extra, providers: { ...extra.providers, imagery } });
}

const get = async (a: ReturnType<typeof testApp>['app'], url: string) => a.inject({ method: 'GET', url, headers: auth() });

describe('Phase 9 — address → facility → preview → navigation target (end to end)', () => {
  it('resolves a typed delivery address to the facility, previews it, and navigates to the VERIFIED ENTRANCE, not the address point', async () => {
    const { imagery } = realImagery({ mapillary: [mlyImage(ENTRANCE)] });
    const route = vi.fn(mockRouting.route);
    const { app: a } = app(imagery, { providers: { routing: { ...mockRouting, route } } });

    // 1–2. Typed address (abbreviated differently) → the facility in our directory.
    const resolved = DestinationResolveResponseSchema.parse((await get(a, `/destinations/resolve?q=${encodeURIComponent('1 fixture way port newark nj')}`)).json());
    expect(resolved.matches[0]).toMatchObject({ facility_id: 'fac-1', matched_on: 'ADDRESS', target_kind: 'VERIFIED_ENTRANCE' });

    // 3–4. Preview Destination.
    const preview = DestinationPreviewSchema.parse((await get(a, `/facilities/${resolved.matches[0]!.facility_id}/preview`)).json());
    expect(preview.target).toMatchObject({ kind: 'VERIFIED_ENTRANCE', coords: ENTRANCE, entrance_id: 'fac-1-gate-b', street: 'Corbin St' });
    expect(preview.target.coords).not.toEqual(ADDRESS_POINT);
    expect(preview.target.message).toMatch(/verified truck entrance on Corbin St/);
    expect(preview.street_level).toMatchObject({ status: 'OK', provider: 'mapillary', fallback_used: false });
    expect(preview.aerial).toMatchObject({ status: 'OK', center: ENTRANCE });
    expect(preview.facility.parking?.description).toMatch(/Overnight parking/);

    // 5. Navigation targets the entrance coordinates.
    const p = await createProfile(a);
    const res = await a.inject({ method: 'POST', url: '/route', headers: auth(), payload: { origin, destination_facility_id: 'fac-1', truck_profile_id: p.id, departure_time: DEPARTURE } });
    expect(res.statusCode).toBe(200);
    expect(route.mock.calls[0]![0].destination).toEqual(ENTRANCE);
    const body = RouteResponseSchema.parse(res.json());
    expect(body.routes[0]!.destination).toEqual(preview.target.coords);
    expect(body.routes[0]!.destination).not.toEqual(ADDRESS_POINT);
    expect(body.routes[0]!.destination_target).toEqual(preview.target);
  });

  it('a facility with no VERIFIED entrance shows the plain "not yet verified" state and navigates to the address', async () => {
    const { imagery } = realImagery({ mapillary: [mlyImage(unverified.address_location!)] });
    const route = vi.fn(mockRouting.route);
    const { app: a } = app(imagery, { providers: { routing: { ...mockRouting, route } } });
    const preview = DestinationPreviewSchema.parse((await get(a, '/facilities/fac-3/preview')).json());
    expect(preview.target).toEqual({ kind: 'ADDRESS_POINT', coords: unverified.address_location, entrance_id: null, street: null, message: NOT_VERIFIED_NAVIGATING_TO_ADDRESS });
    expect(NOT_VERIFIED_NAVIGATING_TO_ADDRESS).toBe('Truck entrance not yet verified — navigating to address');

    const p = await createProfile(a);
    const res = await a.inject({ method: 'POST', url: '/route', headers: auth(), payload: { origin, destination_facility_id: 'fac-3', truck_profile_id: p.id, departure_time: DEPARTURE } });
    expect(res.statusCode).toBe(200);
    // Not the unverified gate either: an unverified point is never presented as the truck entrance.
    expect(route.mock.calls[0]![0].destination).toEqual(unverified.address_location);
    expect(res.json().routes[0].destination_target.message).toBe(NOT_VERIFIED_NAVIGATING_TO_ADDRESS);
  });

  it('with neither a verified entrance nor an address point there is no target — and no route', async () => {
    const { app: a } = app({ primary: new MockImagery(), fallback: null });
    const preview = DestinationPreviewSchema.parse((await get(a, `/facilities/${noEntranceFacility.id}/preview`)).json());
    expect(preview.target.kind).toBe('NONE');
    expect(preview.street_level.status).toBe('NO_COVERAGE');
    expect(preview.aerial).toMatchObject({ status: 'NOT_CONFIGURED', center: null });
    const p = await createProfile(a);
    const res = await a.inject({ method: 'POST', url: '/route', headers: auth(), payload: { origin, destination_facility_id: noEntranceFacility.id, truck_profile_id: p.id, departure_time: DEPARTURE } });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('FACILITY_NO_TRUCK_ENTRANCE');
  });
});

describe('Phase 9 — Mapillary (default adapter): attribution, licence and capture date on every image', () => {
  it('renders each image with "© Mapillary", the creator, CC BY-SA and its capture date; the token stays on the server', async () => {
    const { imagery, log } = realImagery({ mapillary: [mlyImage(ENTRANCE, { id: 'mly-42', creator: 'gatecam' })] });
    const { app: a, ctx } = app(imagery);
    const preview = DestinationPreviewSchema.parse((await get(a, '/facilities/fac-1/preview')).json());
    const img = preview.street_level.images[0]!;
    expect(img).toMatchObject({
      id: 'mly-42',
      provider: 'mapillary',
      captured_at: '2026-05-02T14:30:00.000Z',
      captured_precision: 'DAY',
      age: 'RECENT',
      proximity: 'NEAR',
      display: 'INLINE',
      attribution: { creator: 'gatecam', license: 'CC BY-SA', license_url: 'https://www.mapillary.com/terms', link_url: 'https://www.mapillary.com' },
    });
    expect(img.attribution.text).toBe('© Mapillary · photo by gatecam');
    expect(img.image_path).toBe('/imagery/street/mapillary/mly-42?heading=93');

    // Radius search, OAuth header, token never in a URL.
    const search = log.find((r) => r.url.includes('/images?'))!;
    const su = new URL(search.url);
    expect(su.searchParams.get('lat')).toBe(String(ENTRANCE.lat));
    expect(su.searchParams.get('lng')).toBe(String(ENTRANCE.lng));
    expect(su.searchParams.get('radius')).toBe('50');
    expect(su.searchParams.get('fields')).toContain('captured_at');
    expect(search.headers.authorization).toBe('OAuth mly-token');
    expect(log.every((r) => !r.url.includes('mly-token'))).toBe(true);

    // Image bytes come through our API; the CDN never sees our token.
    const bytes = await get(a, img.image_path);
    expect(bytes.statusCode).toBe(200);
    expect(bytes.headers['content-type']).toBe('image/jpeg');
    expect(bytes.headers['cache-control']).toBe('private, max-age=86400');
    expect(log.find((r) => r.url.startsWith('https://cdn.example.test/'))!.headers.authorization).toBeUndefined();
    expect(ctx.meter.snapshot().calls.mapillary).toBe(2); // one search + one image (both free, both counted)
  });

  it('labels an old or distant image with its capture date — never as current', async () => {
    const fiveYearsAgo = NOW - 5 * 365 * 86_400_000;
    const { imagery } = realImagery({ mapillary: [mlyImage(ENTRANCE, { northM: 42, capturedMs: fiveYearsAgo })] });
    const { app: a } = app(imagery);
    const img = DestinationPreviewSchema.parse((await get(a, '/facilities/fac-1/preview')).json()).street_level.images[0]!;
    expect(img).toMatchObject({ age: 'OLD', proximity: 'DISTANT', captured_at: new Date(fiveYearsAgo).toISOString() });
    expect(img.distance_m).toBe(42);
  });

  it('every street-level image served carries attribution (an image without it fails the schema)', async () => {
    const { imagery } = realImagery({ mapillary: [mlyImage(ENTRANCE, { id: 'a' }), mlyImage(ENTRANCE, { id: 'b', creator: 'x' })] });
    const { app: a } = app(imagery);
    const raw = (await get(a, '/facilities/fac-1/preview')).json();
    for (const img of raw.street_level.images) {
      expect(img.attribution.text).toMatch(/^© Mapillary/);
      expect(img.attribution.license).toBe('CC BY-SA');
      expect(img.captured_at).toBeTruthy();
    }
    const stripped = structuredClone(raw);
    stripped.street_level.images[0].attribution.text = '';
    expect(DestinationPreviewSchema.safeParse(stripped).success).toBe(false);
  });
});

describe('Phase 9 — Google Street View is the fallback ONLY, and every call is metered', () => {
  it('is never called when Mapillary returns a suitable image', async () => {
    const { imagery, googleSearch, log } = realImagery({ mapillary: [mlyImage(ENTRANCE)] });
    const { app: a, ctx } = app(imagery);
    const preview = DestinationPreviewSchema.parse((await get(a, '/facilities/fac-1/preview')).json());
    expect(preview.street_level.provider).toBe('mapillary');
    expect(googleSearch).not.toHaveBeenCalled();
    expect(log.some((r) => r.url.includes('googleapis'))).toBe(false);
    const calls = ctx.meter.snapshot().calls;
    expect(calls.imagery ?? 0).toBe(0);
    expect(calls.imagery_metadata ?? 0).toBe(0);
  });

  it('is called when Mapillary has no suitable image (none, undated, or out of radius) — metadata and image both metered, image never cached', async () => {
    const undated = { ...mlyImage(ENTRANCE, { id: 'undated' }), captured_at: undefined };
    const farAway = mlyImage(ENTRANCE, { id: 'far', northM: 400 });
    const { imagery, googleSearch, log } = realImagery({ mapillary: [undated, farAway] });
    const { app: a, ctx } = app(imagery);
    const preview = DestinationPreviewSchema.parse((await get(a, '/facilities/fac-1/preview')).json());
    expect(googleSearch).toHaveBeenCalledTimes(1);
    expect(preview.street_level).toMatchObject({ status: 'OK', provider: 'google', fallback_used: true });
    const img = preview.street_level.images[0]!;
    expect(img).toMatchObject({
      provider: 'google',
      display: 'OWN_SCREEN_ONLY', // never on a screen with our (non-Google) map
      captured_at: '2019-07-01T00:00:00.000Z',
      captured_precision: 'MONTH',
      age: 'OLD',
      attribution: { text: 'Google Maps', license: null },
    });
    expect(ctx.meter.snapshot().calls.imagery_metadata).toBe(1);
    // The key is only ever on the server's request, never in what the app receives.
    expect(JSON.stringify(preview)).not.toContain('g-key');
    const meta = new URL(log.find((r) => r.url.includes('/streetview/metadata'))!.url);
    expect(meta.searchParams.get('key')).toBe('g-key');
    expect(meta.searchParams.get('location')).toBe(`${ENTRANCE.lat},${ENTRANCE.lng}`);

    for (const n of [1, 2]) {
      const res = await get(a, img.image_path);
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(ctx.meter.snapshot().calls.imagery).toBe(n); // metered every time: Google images are never cached
    }
    const imgReq = new URL(log.filter((r) => r.url.includes('/maps/api/streetview?')).at(-1)!.url);
    expect(Object.fromEntries(imgReq.searchParams)).toMatchObject({ pano: 'pano-abc', size: '640x400', return_error_code: 'true', key: 'g-key' });
    expect(ctx.meter.snapshot().spendUsd.imagery).toBeCloseTo(2 * 0.007, 6); // $7.00 per 1,000 (upper bound: ignores the free 10,000)
  });

  it('is NOT called (no paid fallback) when Mapillary itself fails — the section says unavailable', async () => {
    const { imagery, googleSearch } = realImagery({ mapillary: 'fail' });
    const { app: a } = app(imagery);
    const preview = DestinationPreviewSchema.parse((await get(a, '/facilities/fac-1/preview')).json());
    expect(preview.street_level).toMatchObject({ status: 'UNAVAILABLE', images: [] });
    expect(googleSearch).not.toHaveBeenCalled();
  });

  it('says "no coverage" plainly when neither has an image', async () => {
    const { imagery } = realImagery({ mapillary: [], google: 'ZERO_RESULTS' });
    const { app: a } = app(imagery);
    const preview = DestinationPreviewSchema.parse((await get(a, '/facilities/fac-1/preview')).json());
    expect(preview.street_level).toMatchObject({ status: 'NO_COVERAGE', fallback_used: true, images: [], message: 'No street-level imagery near this entrance yet.' });
  });

  it('pilot/prod refuse the Google fallback until Google confirms serving through our API', async () => {
    const env = { MAPILLARY_ACCESS_TOKEN: 't', GOOGLE_MAPS_API_KEY: 'k' };
    expect(() => createImagery(loadConfig('pilot', { providers: { imageryFallback: 'google' } }, {}), env)).toThrow(/proxyApprovalRef/);
    const ok = createImagery(loadConfig('pilot', { providers: { imageryFallback: 'google' }, imagery: { google: { proxyApprovalRef: 'GMP-123' } } }, {}), env);
    expect(ok.fallback?.name).toBe('google');
    expect(createImagery(loadConfig('pilot', {}, {}), env).fallback).toBeNull(); // pilot default: off
    expect(() => createImagery(loadConfig('pilot', {}, {}), {})).toThrow(/MAPILLARY_ACCESS_TOKEN/);
    // A Google image requested in a pilot without the confirmation is refused at the endpoint too.
    const fake = new MockImagery('google', (c) => [mockStreetImage(c, { id: 'pano-x' })], { searchMeter: 'imagery_metadata', imageMeter: 'imagery' });
    const { app: a } = app({ primary: new MockImagery('mapillary', () => []), fallback: fake }, { config: { environment: 'pilot', rights: { allowUnverified: true } } as never });
    const res = await get(a, '/imagery/street/google/pano-x');
    expect(res.statusCode).toBe(451);
  });
});

describe('Phase 9 — directory resolution, facility conditions, input validation', () => {
  it('matches addresses with abbreviations and names; never guesses outside the directory', async () => {
    const { app: a } = app({ primary: new MockImagery(), fallback: null });
    const q = async (s: string) => DestinationResolveResponseSchema.parse((await get(a, `/destinations/resolve?q=${encodeURIComponent(s)}`)).json());
    expect((await q('200 Port Street')).matches.map((m) => m.facility_id)).toEqual(['fac-3']);
    expect((await q('harbor logistics')).matches[0]).toMatchObject({ facility_id: 'fac-3', matched_on: 'NAME', target_kind: 'ADDRESS_POINT' });
    const none = await q('999 Nowhere Rd');
    expect(none.matches).toEqual([]);
    expect(none.message).toMatch(/No facility in the DrayVision directory/);
    expect((await get(a, '/destinations/resolve?q=a')).statusCode).toBe(400);
  });

  it('a terminal’s gate wait is an estimate with its confidence (Phase 11); "No data — we won’t guess" otherwise', async () => {
    const fresh = { facility_id: 'fac-1', observed_at: new Date(NOW - 20 * 60_000).toISOString(), wait_minutes: 35, source: 'DRIVER_REPORT' as const };
    const stale = { facility_id: 'fac-3', observed_at: new Date(NOW - 2 * 86_400_000).toISOString(), wait_minutes: 90, source: 'TERMINAL_FEED' as const };
    const { app: a } = app({ primary: new MockImagery(), fallback: null }, { waits: [fresh, stale] });
    const p1 = DestinationPreviewSchema.parse((await get(a, '/facilities/fac-1/preview')).json());
    // One driver report: shown, but labelled LOW confidence with its basis — never a bare number.
    expect(p1.wait).toMatchObject({ status: 'ESTIMATE', minutes: { typical: 35 }, confidence: 'LOW', basis: { driver_reports: 1 } });
    expect(p1.wait!.status === 'ESTIMATE' && p1.wait!.basis_text).toMatch(/^Only 1 driver report in the last 2 h, newest 20 min ago/);
    // Waits are no longer "conditions": nothing else reported → No data.
    expect(p1.conditions).toMatchObject({ status: 'NO_DATA', reports: [], message: NO_DATA_WONT_GUESS });
    const p3 = DestinationPreviewSchema.parse((await get(a, '/facilities/fac-3/preview')).json());
    expect(p3.wait).toBeNull(); // not a terminal in the port directory
    expect(p3.port).toBeNull();
    expect(p3.conditions).toMatchObject({ status: 'NO_DATA', reports: [], message: NO_DATA_WONT_GUESS });
    expect(p3.driver_photos).toMatchObject({ status: 'NONE_YET', photos: [] });
  });

  it('rejects malformed image requests and unknown providers', async () => {
    const { app: a } = app({ primary: new MockImagery(), fallback: null });
    expect((await get(a, '/imagery/street/mock/mock-1?heading=999')).statusCode).toBe(400);
    expect((await get(a, '/imagery/street/google/pano-1')).statusCode).toBe(404); // no fallback configured
    expect((await get(a, '/imagery/street/mock/..%2F..%2Fetc')).statusCode).toBe(400);
    const ok = await get(a, '/imagery/street/mock/mock-1');
    expect(ok.statusCode).toBe(200);
  });

  it('the Google adapter points the camera at the target and reads the month-precision capture date', async () => {
    const { http } = fakeHttp();
    const g = new GoogleStreetViewImagery('k', http, { baseUrl: 'https://maps.googleapis.com', size: '640x400', fovDeg: 90, timeoutMs: 1000, maxImageBytes: 1e6 });
    const [img] = (await g.getStreetLevel(ENTRANCE, 50)) as [StreetLevelImage];
    expect(img.captured_at).toBe('2019-07-01T00:00:00.000Z');
    expect(img.heading_deg).toBe(180); // pano is due north of the entrance → look south
    expect(img.url).not.toContain('key=');
    expect(haversineM(img.location, ENTRANCE)).toBeLessThan(30);
  });
});
