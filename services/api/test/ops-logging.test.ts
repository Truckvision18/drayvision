import type { LngLat } from '@drayvision/shared';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { Alerter, MemoryAlertStore } from '../src/ops/alerts.js';
import { acceptRequestId, jsonLogger, LOCATION, REDACTED, scrubLine, secretValues } from '../src/ops/log.js';
import type { RoutingProvider } from '../src/providers/types.js';
import { auth, createProfile, DEPARTURE, engineWith, testContext } from './helpers.js';

/**
 * Phase 13 acceptance: the log-scrub test. A realistic session — keys in the environment, a
 * driver's real coordinates in requests, a provider failing with its key and the driver's
 * position in its error, alerts, the worker's logger — and not one API key, password or driver
 * location reaches a log line, an alert or the alert webhook. The logs stay useful: every line is
 * keyed by request id, and route decisions by route id.
 */
const ENV = {
  NY511_API_KEY: 'ny511-k3y-SECRET-0001',
  MAPTILER_KEY: 'mt-k3y-SECRET-0002',
  GOOGLE_MAPS_API_KEY: 'AIzaSECRET-google-0003',
  MAPILLARY_ACCESS_TOKEN: 'MLY|SECRET|0004',
  TOLLSMART_API_KEY: 'tollsmart-SECRET-0005',
  OPS_TOKEN: 'ops-token-SECRET-0006',
  METRICS_PSEUDONYM_KEY: 'pseudonym-SECRET-0007',
  ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/services/SECRET-0008',
  DATABASE_URL: 'postgres://drayvision:pg-SECRET-0009@db:5432/drayvision',
};
const SECRETS = [...Object.values(ENV), 'pg-SECRET-0009'];

// Where the driver actually is, and where they're going (5-decimal GPS fixes, ~1 m).
const AT: LngLat = { lng: -74.15123, lat: 40.68011 };
const TO: LngLat = { lng: -74.12345, lat: 40.69876 };
const TRACE = ['40.68011', '74.15123', '40.69876', '74.12345', '40.6801', '74.1512'];

function collector() {
  const lines: string[] = [];
  return { lines, target: { write: (s: string) => (lines.push(...s.split('\n').filter((l) => l.trim() !== '')), true) } };
}

describe('Phase 13 acceptance: log scrubbing', () => {
  it('no API key, password or driver location appears in any log line, alert or webhook body', async () => {
    const { lines, target } = collector();
    const webhookBodies: string[] = [];
    let webhookUp = true;
    const log = jsonLogger({ service: 'api', env: ENV, target });
    // The routing engine fails the second time, with its key and the driver's position in the error.
    const engine = engineWith([
      [AT.lng, AT.lat],
      [TO.lng, TO.lat],
    ]);
    let failNext = false;
    const routing: RoutingProvider = {
      ...engine,
      async route(req) {
        if (failNext) throw new Error(`GET https://router.example.invalid/route?key=${ENV.MAPTILER_KEY}&origin=${req.origin.lat},${req.origin.lng} failed: ECONNREFUSED (truck at ${req.origin.lat}, ${req.origin.lng} heading to lat: ${req.destination.lat})`);
        return engine.route(req);
      },
    };
    const ctx = testContext({ env: ENV, providers: { routing }, log });
    ctx.alerts = new Alerter({
      store: new MemoryAlertStore(),
      log,
      environment: 'test',
      webhookUrl: ENV.ALERT_WEBHOOK_URL,
      webhookTimeoutMs: 1_000,
      repeatAfterMinutes: 60,
      secrets: secretValues(ENV),
      fetch: async (url, init) => {
        webhookBodies.push(init.body);
        if (!webhookUp) throw new Error(`POST ${url} failed: getaddrinfo ENOTFOUND`);
        return { ok: true, status: 200 };
      },
    });
    const app = buildApp(ctx, { logger: { stream: target } });

    // ---- a driver session -------------------------------------------------------------------------
    const p = await createProfile(app);
    const planned = await app.inject({
      method: 'POST',
      url: '/route',
      headers: { ...auth(), 'x-request-id': 'trace-route-0001' },
      payload: { origin: AT, destination_coords: TO, truck_profile_id: p.id, departure_time: DEPARTURE },
    });
    expect(planned.statusCode).toBe(200);
    expect(planned.headers['x-request-id']).toBe('trace-route-0001');
    failNext = true;
    const failed = await app.inject({ method: 'POST', url: '/route', headers: { ...auth(), 'x-request-id': 'trace-route-0002' }, payload: { origin: AT, destination_coords: { lng: -74.11111, lat: 40.71111 }, truck_profile_id: p.id, departure_time: DEPARTURE } });
    expect(failed.statusCode).toBe(500);
    // Location and keys in query strings, an ops token header, a key in a proxied tile URL.
    await app.inject({ url: `/traffic?bbox=${AT.lng - 0.05},${AT.lat - 0.05},${AT.lng + 0.05},${AT.lat + 0.05}` });
    await app.inject({ url: `/services/nearby?lat=${AT.lat}&lng=${AT.lng}&near=${AT.lat},${AT.lng}` });
    await app.inject({ url: `/tiles/maptiler/proxy/tiles/v3/14/4823/6160.pbf?key=${ENV.MAPTILER_KEY}`, headers: { 'x-device-id': 'device-A' } });
    await app.inject({ url: '/ops/alerts', headers: { 'x-ops-token': ENV.OPS_TOKEN, authorization: `Bearer ${ENV.OPS_TOKEN}` } });
    // Code that logs a location or a credential by mistake.
    app.log.info({ geometry: [[AT.lng, AT.lat], [TO.lng, TO.lat]], device_location: AT, note: `driver at ${AT.lat}, ${AT.lng}` }, 'debug: rerouting');
    app.log.warn({ headers: { authorization: `OAuth ${ENV.MAPILLARY_ACCESS_TOKEN}` }, upstream: `https://graph.mapillary.com/images?access_token=${ENV.MAPILLARY_ACCESS_TOKEN}&bbox=${AT.lng},${AT.lat},${TO.lng},${TO.lat}` }, 'mapillary 401');

    // ---- the worker's logger, and alerts (one webhook delivery fails) -----------------------------
    const worker = jsonLogger({ service: 'worker', env: ENV, target });
    worker.error({ err: new Error(`connect to ${ENV.DATABASE_URL} failed`) }, 'database unreachable');
    worker.warn({ url: `https://511ny.org/api/getevents?key=${ENV.NY511_API_KEY}&format=json` }, 'feed poll failed');
    await ctx.alerts.raise({ kind: 'FEED_STALE', key: 'ny511', summary: `ny511 stale: last poll https://511ny.org/api/getevents?key=${ENV.NY511_API_KEY} failed`, details: { location: AT, near: `${AT.lat},${AT.lng}`, token: ENV.TOLLSMART_API_KEY } });
    webhookUp = false;
    await ctx.alerts.raise({ kind: 'PORT_PIPELINE_FAILURE', key: 'x', summary: `trip near ${AT.lat}, ${AT.lng} failed`, details: { points: [[AT.lng, AT.lat]] } });
    await new Promise((r) => setTimeout(r, 20)); // webhook deliveries are fire-and-forget

    // ---- the proof ----------------------------------------------------------------------------------
    const everything = [...lines, ...webhookBodies, JSON.stringify(await ctx.alerts.recent())].join('\n');
    expect(lines.length).toBeGreaterThan(15);
    expect(webhookBodies).toHaveLength(2);
    for (const secret of SECRETS) expect(everything, `secret ${secret}`).not.toContain(secret);
    for (const coord of TRACE) expect(everything, `coordinate ${coord}`).not.toContain(coord);
    expect(everything).not.toContain('127.0.0.1'); // no client IP either

    // …and the logs are still useful.
    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    const decision = parsed.find((l) => l.msg === 'route safety decision')!;
    expect(decision).toMatchObject({ request_id: 'trace-route-0001', outcome: 'ROUTES', route_ids: [expect.any(String)] });
    const error = parsed.find((l) => l.request_id === 'trace-route-0002' && l.level === 50)!;
    expect(error.err).toMatchObject({ message: expect.stringContaining(`key=${REDACTED}`) });
    expect(JSON.stringify(error.err)).toContain(LOCATION);
    const requestLines = parsed.filter((l) => 'req' in l);
    expect(requestLines.length).toBeGreaterThan(5);
    for (const l of requestLines) {
      expect(l.request_id).toEqual(expect.any(String));
      expect(Object.keys(l.req as object).sort()).toEqual(['method', 'route', 'url'].filter((k) => k in (l.req as object)).sort());
    }
    expect(everything).toContain(`bbox=${LOCATION}`);
    expect(everything).toContain(`key=${REDACTED}`);
    expect(parsed.find((l) => l.msg === 'debug: rerouting')).toMatchObject({ geometry: LOCATION, device_location: LOCATION, note: `driver at ${LOCATION}` });
    expect(parsed.some((l) => l.msg === 'alert webhook delivery failed (the alert is in the log)')).toBe(true);
  });

  it('scrubs the shapes a location or a credential takes', () => {
    const secrets = secretValues(ENV);
    const line = (o: object) => JSON.parse(scrubLine(JSON.stringify(o), secrets)) as Record<string, unknown>;
    expect(line({ lat: 40.68011, lng: -74.15123, n: 3 })).toEqual({ lat: LOCATION, lng: LOCATION, n: 3 });
    expect(line({ shape: 'a~l~Fjk~uOwHJy@P', waypoints: [{ lon: -74.1, lat: 40.6 }] })).toEqual({ shape: LOCATION, waypoints: LOCATION });
    expect(line({ x: [[-74.15123, 40.68011], [-74.1, 40.6]] })).toEqual({ x: [LOCATION, LOCATION] });
    expect(line({ msg: 'pos -74.15123,40.68011 and "lat": 40.7' }).msg).toBe(`pos ${LOCATION} and "lat": ${LOCATION}`);
    expect(line({ msg: `postgres://drayvision:pg-SECRET-0009@db/drayvision` }).msg).toBe(`postgres://drayvision:${REDACTED}@db/drayvision`);
    expect(line({ Authorization: 'Bearer abc.def.ghi', 'X-Api-Key': 'k' })).toEqual({ Authorization: REDACTED, 'X-Api-Key': REDACTED });
    expect(line({ counts: [3, 4], version: [1, 2] })).toEqual({ counts: [3, 4], version: [1, 2] }); // integer pairs aren't coordinates
    expect(scrubLine('not json: key=abcdef and 40.68011, -74.15123', secrets)).toBe(`not json: key=${REDACTED} and ${LOCATION}`);
  });

  it('accepts a sane client request id, and makes one up otherwise', () => {
    expect(acceptRequestId('trace-route-0001')).toBe('trace-route-0001');
    expect(acceptRequestId(['abcdefgh-1'])).toBe('abcdefgh-1');
    for (const bad of ['short', 'has space in it', 'x'.repeat(65), '<script>alert(1)</script>', 7, undefined]) expect(acceptRequestId(bad)).toBeNull();
  });

  it('the worker logger scrubs secrets nested anywhere in what it is given', () => {
    const { lines, target } = collector();
    jsonLogger({ service: 'worker', env: ENV, target }).warn({ alert: { details: { url: `${ENV.ALERT_WEBHOOK_URL}?x=1`, err: new Error(`401 from ${ENV.GOOGLE_MAPS_API_KEY}`) } } }, 'x');
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('SECRET-0008');
    expect(lines[0]).not.toContain(ENV.GOOGLE_MAPS_API_KEY);
  });
});
