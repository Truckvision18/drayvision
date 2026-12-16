import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HealthResponseSchema, RouteResponseSchema, type LngLat } from '@drayvision/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config/index.js';
import { buildApp } from '../src/app.js';
import type { AppContext } from '../src/context.js';
import { Alerter, MemoryAlertStore } from '../src/ops/alerts.js';
import { READINESS_ORDER, Readiness, type ReadinessCheck, type ReadinessStepName } from '../src/ops/readiness.js';
import { ValhallaRouting } from '../src/providers/valhalla.js';
import { auth, createProfile, DEPARTURE, destination, origin, testContext } from './helpers.js';

/**
 * Phase 13 acceptance: killing the routing container produces a not-ready state + alert — not
 * routes served on stale or unknown data. A fake Valhalla answers /status the way the real one
 * does (docs/docs/api/status.md: `version`, `tileset_last_modified`) and /route with a trip; the
 * test kills it, brings it back with the wrong graph, then the wrong engine, then the right one.
 */

/** Google's polyline algorithm at precision 6 — what Valhalla returns as a leg's `shape`. */
function encodePolyline(points: Array<[number, number]>, precision = 6): string {
  const f = 10 ** precision;
  const enc = (v: number): string => {
    let x = v < 0 ? ~(v << 1) : v << 1;
    let s = '';
    while (x >= 0x20) {
      s += String.fromCharCode((0x20 | (x & 0x1f)) + 63);
      x >>= 5;
    }
    return s + String.fromCharCode(x + 63);
  };
  let out = '';
  let lastLat = 0;
  let lastLng = 0;
  for (const [lng, lat] of points) {
    const la = Math.round(lat * f);
    const ln = Math.round(lng * f);
    out += enc(la - lastLat) + enc(ln - lastLng);
    lastLat = la;
    lastLng = ln;
  }
  return out;
}

const GRAPH = '2026-11-01';
const ENGINE = '3.5.1';
const TILESET = 1_762_000_000;

class FakeValhalla {
  version = ENGINE;
  tileset = TILESET;
  routeCalls = 0;
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private port = 0;

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<void> {
    const server = createServer((req, res) => this.handle(req, res));
    server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(this.port, '127.0.0.1', r));
    this.port = (server.address() as AddressInfo).port; // same port on every restart, like a container
    this.server = server;
  }

  /** `docker kill` the routing container: the port stops answering at once. */
  async kill(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url?.startsWith('/status')) return json(200, { version: this.version, tileset_last_modified: this.tileset, available_actions: ['status', 'route'] });
    if (req.url?.startsWith('/route')) {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        this.routeCalls++;
        const body = JSON.parse(raw) as { locations: Array<{ lat: number; lon: number }> };
        const [a, b] = [body.locations[0]!, body.locations.at(-1)!];
        const shape = encodePolyline([
          [a.lon, a.lat],
          [b.lon, b.lat],
        ]);
        const trip = {
          summary: { length: 1.1, time: 100 },
          legs: [
            {
              shape,
              summary: { length: 1.1, time: 100 },
              maneuvers: [
                { instruction: 'Drive north on Doremus Avenue.', type: 1, length: 1.1, time: 100, begin_shape_index: 0, end_shape_index: 1, street_names: ['Doremus Avenue'] },
                { instruction: 'You have arrived.', type: 4, length: 0, time: 0, begin_shape_index: 1, end_shape_index: 1 },
              ],
            },
          ],
        };
        json(200, { trip });
      });
      return;
    }
    json(404, { error: 'not found' });
  }
}

const valhallas: FakeValhalla[] = [];
afterEach(async () => {
  for (const v of valhallas.splice(0)) await v.kill();
});

/** The real readiness checks against the fake engine, with the graph data-version.json recorded. */
async function deployment(config: NonNullable<Parameters<typeof testContext>[0]>['config'] = {}) {
  const valhalla = new FakeValhalla();
  valhallas.push(valhalla);
  await valhalla.start();
  const routing = new ValhallaRouting({ baseUrl: valhalla.url, timeoutMs: 1_000, maxAlternates: 3, truckCosting: loadConfig('test', {}, {}).routing.truckCosting, graphVersion: GRAPH, engineVersion: ENGINE });
  const ctx: AppContext = testContext({ config, providers: { routing }, readiness: 'checks' });
  ctx.data = { ...ctx.data, routingGraphVersion: GRAPH, routingEngineVersion: ENGINE, routingRegion: 'nynj-metro' };
  return { valhalla, ctx, app: buildApp(ctx) };
}

type App = Awaited<ReturnType<typeof deployment>>['app'];
const plan = (app: App, profileId: string, to: LngLat = destination) =>
  app.inject({ method: 'POST', url: '/route', headers: auth(), payload: { origin, destination_coords: to, truck_profile_id: profileId, departure_time: DEPARTURE } });
const health = async (app: App) => {
  const r = await app.inject({ url: '/health' });
  return { code: r.statusCode, body: HealthResponseSchema.parse(r.json()) };
};

describe('Phase 13 acceptance: the startup sequence and killing the routing container', () => {
  it('serves nothing but /health, /ready and ops until the startup sequence passes, in order', async () => {
    const { ctx, app } = await deployment();
    const before = await app.inject({ method: 'POST', url: '/profiles', headers: auth(), payload: {} });
    expect(before.statusCode).toBe(503);
    expect(before.json()).toMatchObject({ error: 'NOT_READY', message: 'DrayVision is starting up. Try again shortly.' });
    expect(before.headers['retry-after']).toBe(String(ctx.config.ops.readiness.checkIntervalSeconds));
    expect((await app.inject({ url: '/ready' })).statusCode).toBe(503);
    expect((await health(app)).body).toMatchObject({ status: 'not_ready', ready: false, readiness: { failed: null, reason: 'startup checks have not run yet' } });

    const state = await ctx.readiness.check();
    expect(state.steps.map((s) => [s.step, s.status])).toEqual(READINESS_ORDER.map((s) => [s, 'OK']));
    expect(state.steps.find((s) => s.step === 'ROUTING')!.detail).toBe(`valhalla ${ENGINE} up; graph ${GRAPH} (nynj-metro)`);
    expect((await app.inject({ url: '/ready' })).json()).toMatchObject({ ready: true, failed: null });

    // /health reports every data version.
    const h = await health(app);
    expect(h.code).toBe(200);
    expect(h.body).toMatchObject({ status: 'ok', ready: true, dependencies: { routing: 'up' } });
    expect(h.body.data_versions).toEqual({
      routing_graph: GRAPH,
      routing_engine: ENGINE,
      restrictions: 'test-restrictions-1',
      facilities: 'test-facilities-1',
      rights_registry: expect.any(String),
      camera_registry: expect.any(String),
    });
  });

  it('killing the routing engine → not ready + alert, no route served (not even a cached one) until the KNOWN graph is back', async () => {
    const { valhalla, ctx, app } = await deployment();
    expect((await ctx.readiness.check()).ready).toBe(true);
    const p = await createProfile(app);
    const ok = await plan(app, p.id);
    expect(ok.statusCode).toBe(200);
    expect(RouteResponseSchema.parse(ok.json()).routes[0]!.data_versions).toMatchObject({ routing_graph: GRAPH, routing_engine: `valhalla ${ENGINE}`, routing_region: 'nynj-metro' });
    expect(valhalla.routeCalls).toBe(1);

    // ---- docker kill routing --------------------------------------------------------------------
    await valhalla.kill();
    // A route that isn't cached reaches the dead engine: it fails, and the API re-checks at once.
    const recheck = vi.spyOn(ctx.readiness, 'recheckSoon');
    const failed = await plan(app, p.id, { lng: -74.0, lat: 40.72 });
    expect(failed.statusCode).toBe(502);
    expect(recheck).toHaveBeenCalledTimes(1);
    const down = await ctx.readiness.check(); // joins the re-check already running
    expect(down).toMatchObject({ ready: false, failed: 'ROUTING' });
    expect(down.reason).toMatch(/routing engine not responding \(expected graph 2026-11-01\)/);

    // Not ready: no route at all — not even the one cached a moment ago on the same graph.
    const cached = await plan(app, p.id);
    expect(cached.statusCode).toBe(503);
    expect(cached.json()).toMatchObject({ error: 'NOT_READY', message: expect.stringMatching(/Route planning is paused/) });
    const validate = await app.inject({ method: 'POST', url: '/safety/validate', headers: auth(), payload: { geometry: [[origin.lng, origin.lat], [destination.lng, destination.lat]], truck_profile_id: p.id } });
    expect(validate.statusCode).toBe(503);
    expect(valhalla.routeCalls).toBe(1);
    expect((await app.inject({ url: '/ready' })).json()).toMatchObject({ ready: false, failed: 'ROUTING' });
    const h = await health(app);
    expect(h.code).toBe(503);
    expect(h.body).toMatchObject({ status: 'not_ready', ready: false, dependencies: { routing: 'down' }, readiness: { failed: 'ROUTING' } });
    // …and an alert went out.
    const notReady = ctx.alerts.sent.filter((a) => a.kind === 'NOT_READY');
    expect(notReady).toHaveLength(1);
    expect(notReady[0]).toMatchObject({ severity: 'HIGH', details: { failed: 'ROUTING' } });
    // Endpoints that don't need the routing engine keep working.
    expect((await app.inject({ url: '/profiles', headers: auth() })).statusCode).toBe(200);
    expect((await app.inject({ url: '/traffic?bbox=-74.2,40.6,-73.9,40.8' })).statusCode).toBe(200);

    // ---- it comes back with a REBUILT graph: unknown data version → still not ready -------------
    valhalla.tileset = TILESET + 86_400;
    await valhalla.start();
    const rebuilt = await ctx.readiness.check();
    expect(rebuilt).toMatchObject({ ready: false, failed: 'ROUTING' });
    expect(rebuilt.reason).toMatch(/different tile set than at startup \(tileset_last_modified 1762000000 → 1762086400\): unknown data version/);
    expect((await plan(app, p.id)).statusCode).toBe(503);

    // ---- …or with a different ENGINE than the graph was built for → still not ready ------------
    await valhalla.kill();
    valhalla.tileset = TILESET;
    valhalla.version = '3.6.0';
    await valhalla.start();
    const wrongEngine = await ctx.readiness.check();
    expect(wrongEngine.reason).toMatch(/routing engine is 3\.6\.0 but graph 2026-11-01 was built for 3\.5\.1: unknown data version/);
    expect((await plan(app, p.id)).statusCode).toBe(503);
    expect(valhalla.routeCalls).toBe(1); // nothing was ever routed on the unknown data

    // ---- the known engine + graph again → ready, routes served -------------------------------------
    await valhalla.kill();
    valhalla.version = ENGINE;
    await valhalla.start();
    expect((await ctx.readiness.check()).ready).toBe(true);
    expect((await plan(app, p.id, { lng: -74.0, lat: 40.72 })).statusCode).toBe(200);
    expect((await health(app)).body.status).toBe('ok');
    // One outage → one NOT_READY alert (not one per check), then one READY.
    expect(ctx.alerts.sent.filter((a) => a.kind === 'NOT_READY' || a.kind === 'READY').map((a) => a.kind)).toEqual(['NOT_READY', 'READY']);

    // A NEW outage right after recovery alerts again (it is not a repeat of the last one).
    await valhalla.kill();
    expect((await ctx.readiness.check()).ready).toBe(false);
    expect(ctx.alerts.sent.filter((a) => a.kind === 'NOT_READY')).toHaveLength(2);
  });

  it('dev (holdAllUntilReady: false): the same sequence gates route planning and validation, but the map and profiles stay usable', async () => {
    expect(loadConfig('dev', {}, {}).ops.readiness.holdAllUntilReady).toBe(false);
    for (const env of ['pilot', 'test'] as const) expect(loadConfig(env, {}, {}).ops.readiness.holdAllUntilReady).toBe(true);
    const { valhalla, ctx, app } = await deployment({ ops: { readiness: { holdAllUntilReady: false } } });
    await valhalla.kill(); // no routing graph served yet
    expect((await ctx.readiness.check()).failed).toBe('ROUTING');
    const p = await createProfile(app);
    expect((await app.inject({ url: '/profiles', headers: auth() })).statusCode).toBe(200);
    expect((await app.inject({ url: '/tiles/config', headers: auth() })).statusCode).toBe(200);
    const route = await plan(app, p.id);
    expect(route.statusCode).toBe(503);
    expect(route.json()).toMatchObject({ error: 'NOT_READY' });
    expect((await app.inject({ method: 'POST', url: '/safety/validate', headers: auth(), payload: {} })).statusCode).toBe(503);
    expect((await health(app)).body).toMatchObject({ status: 'not_ready', readiness: { failed: 'ROUTING' } });
  });

  it('a safety-layer outage at startup is the top-severity (CRITICAL) alert, and no route is served', async () => {
    // Pilot rule: no restriction records loaded = no safety validation = no routes.
    const { ctx, app } = await deployment({ safety: { requireRestrictionData: true } });
    const state = await ctx.readiness.check();
    expect(state).toMatchObject({ ready: false, failed: 'SAFETY' });
    expect(state.reason).toBe('SAFETY: restriction dataset test-restrictions-1 has no records');
    expect(ctx.alerts.sent.map((a) => [a.kind, a.severity])).toEqual([
      ['SAFETY_VALIDATION_OUTAGE', 'CRITICAL'],
      ['NOT_READY', 'HIGH'],
    ]);
    expect((await app.inject({ method: 'POST', url: '/route', headers: auth(), payload: {} })).statusCode).toBe(503);
    expect((await health(app)).body.readiness.steps.map((s) => s.status)).toEqual(['OK', 'OK', 'OK', 'OK', 'OK', 'FAILED']);
  });
});

describe('a routing graph built while the API runs (dev: make up, then make tiles)', () => {
  it('stays not ready, and says to restart the API instead of "missing"', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dv-graph-'));
    try {
      const file = join(dir, 'data-version.json');
      const { ctx, app } = await deployment({ paths: { routingDataVersionFile: file } });
      ctx.data = { ...ctx.data, routingGraphVersion: 'not-built', routingEngineVersion: null, routingDataVersionSha256: null };
      let state = await ctx.readiness.check();
      expect(state).toMatchObject({ ready: false, failed: 'ROUTING' });
      expect(state.reason).toBe(`ROUTING: no routing graph recorded (${file} missing): unknown data version`);

      writeFileSync(file, JSON.stringify({ osmExtractDate: GRAPH, valhallaVersion: ENGINE }));
      state = await ctx.readiness.check();
      expect(state).toMatchObject({ ready: false, failed: 'ROUTING' });
      expect(state.reason).toBe(`ROUTING: a routing graph was built after this process started (${file} is there now): restart the API to load it`);
      expect((await app.inject({ url: '/ready' })).statusCode).toBe(503);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('startup grace: dependencies still starting under `docker compose up`', () => {
  const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
  /** A Readiness whose checks and clock the test controls. */
  function rig(graceSeconds: number) {
    let t = Date.parse('2026-11-06T12:00:00Z');
    const failing = new Set<ReadinessStepName>();
    const check = (step: ReadinessStepName): ReadinessCheck => async () => (failing.has(step) ? { ok: false, detail: `${step} down` } : { ok: true, detail: 'ok' });
    const checks = Object.fromEntries(READINESS_ORDER.map((s) => [s, check(s)])) as Record<ReadinessStepName, ReadinessCheck>;
    const now = () => new Date(t);
    const alerts = new Alerter({ store: new MemoryAlertStore(), log: silent, environment: 'test', webhookUrl: null, webhookTimeoutMs: 1_000, repeatAfterMinutes: 60, now });
    const readiness = new Readiness({ checks, alerter: alerts, now, startupGraceSeconds: graceSeconds });
    return { readiness, alerts, failing, advance: (s: number) => (t += s * 1000), kinds: () => alerts.sent.map((a) => a.kind) };
  }

  it('Valhalla still loading at startup: not ready at once, no alert unless it is still down when the grace ends', async () => {
    const r = rig(180);
    r.failing.add('ROUTING');
    expect(await r.readiness.check()).toMatchObject({ ready: false, failed: 'ROUTING' });
    r.advance(60);
    expect((await r.readiness.check()).ready).toBe(false);
    expect(r.kinds()).toEqual([]); // not ready (and /ready says so) — but nobody is paged yet
    r.advance(121);
    await r.readiness.check();
    expect(r.kinds()).toEqual(['NOT_READY']); // still down after 3 minutes: alert
    r.failing.clear();
    expect((await r.readiness.check()).ready).toBe(true);
    expect(r.kinds()).toEqual(['NOT_READY', 'READY']);
  });

  it('a dependency that finishes starting inside the grace raises nothing; the first outage after that alerts at once', async () => {
    const r = rig(180);
    r.failing.add('DB');
    await r.readiness.check();
    r.advance(20);
    r.failing.clear();
    expect((await r.readiness.check()).ready).toBe(true);
    expect(r.kinds()).toEqual([]); // a clean start: no NOT_READY, so no READY either
    r.failing.add('ROUTING'); // the routing container is killed later
    await r.readiness.check();
    expect(r.kinds()).toEqual(['NOT_READY']);
  });

  it('config, keys, rights and safety failures are never "still starting": they alert at once', async () => {
    for (const step of ['KEYS', 'RIGHTS', 'SAFETY'] as const) {
      const r = rig(180);
      r.failing.add(step);
      await r.readiness.check();
      expect(r.kinds()).toEqual(step === 'SAFETY' ? ['SAFETY_VALIDATION_OUTAGE', 'NOT_READY'] : ['NOT_READY']);
    }
    // No grace configured (dev / test): every failure alerts at once.
    const r = rig(0);
    r.failing.add('ROUTING');
    await r.readiness.check();
    expect(r.kinds()).toEqual(['NOT_READY']);
  });
});
