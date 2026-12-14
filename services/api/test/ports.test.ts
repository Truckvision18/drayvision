import {
  CurrentTrackingSchema,
  DestinationPreviewSchema,
  PortReportResultSchema,
  PortsResponseSchema,
  TerminalDetailSchema,
  TrackingPointsAckSchema,
  TrackingSessionSchema,
  TrackingStopResultSchema,
  WaitEstimateSchema,
  type Facility,
  type TrackingPoint,
  type WaitEstimate,
  type WaitTimeObservation,
} from '@drayvision/shared';
import type { RouteOptions } from 'fastify';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/index.js';
import { buildApp } from '../src/app.js';
import { estimateHeadline, estimateWait, type WaitCorrection } from '../src/ports/estimate.js';
import { gateDwell } from '../src/ports/dwell.js';
import { MockTerminalStatus } from '../src/ports/status.js';
import type { MemoryPortStore } from '../src/ports/store.js';
import { ACCOUNT, DEPARTURE, OTHER_ACCOUNT, auth, createProfile, facility, noEntranceFacility, origin, testContext } from './helpers.js';

/** Phase 11 acceptance: NY/NJ port intelligence (server side). */

const T0 = Date.parse('2026-11-06T12:00:00.000Z');
const GATE = facility.truck_entrances[0]!.coords; // fac-1's verified gate: { lng: -74.1, lat: 40.67 }

const entrance = (over: Partial<Facility['truck_entrances'][number]> & Pick<Facility['truck_entrances'][number], 'id' | 'coords' | 'street'>): Facility['truck_entrances'][number] => ({
  is_primary: false,
  verified_by: 'ops@drayvision',
  verified_at: '2026-01-01T00:00:00.000Z',
  source: 'OFFICIAL',
  notes: null,
  last_confirmed_at: null,
  review: null,
  contribution_id: null,
  decayed_at: null,
  ...over,
});

/** A second terminal (fixture directory: last verified 2026-06-01 → stale) with a separate verified empties gate and an unverified chassis gate. */
const portTwo: Facility = {
  ...facility,
  id: 'fac-port-2',
  name: 'Fixture Elizabeth Terminal',
  street_address: '2 Fixture Blvd, Elizabeth, NJ',
  truck_entrances: [
    entrance({ id: 'fac-port-2-main', coords: { lng: -74.0008, lat: 40.704 }, street: 'Fixture Blvd', is_primary: true }),
    entrance({ id: 'fac-port-2-empties', coords: { lng: -74.003, lat: 40.7046 }, street: 'Empty Lane', source: 'DRIVER_VERIFIED', verified_by: 'drivers', verified_at: '2026-10-01T00:00:00.000Z' }),
    entrance({ id: 'fac-port-2-chassis', coords: { lng: -74.004, lat: 40.7035 }, street: 'Chassis Rd', source: 'UNVERIFIED', verified_by: null, verified_at: null }),
  ],
};

function setup(opts: Parameters<typeof testContext>[0] = {}) {
  const ctx = testContext({ facilities: [facility, noEntranceFacility, portTwo], ...opts });
  let t = T0;
  ctx.now = () => new Date(t);
  const routes: RouteOptions[] = [];
  const app = buildApp(ctx, { onRoute: (r) => routes.push(r) });
  return {
    ctx,
    app,
    routes,
    store: ctx.ports.store as MemoryPortStore,
    advanceMin: (m: number) => (t += m * 60_000),
    now: () => t,
  };
}

const parked = { vehicle_state: 'PARKED' } as const;
const ago = (min: number, from = T0) => new Date(from - min * 60_000).toISOString();
const obs = (min: number, wait: number, source: WaitTimeObservation['source'] = 'DRIVER_REPORT', facility_id = 'fac-1'): WaitTimeObservation => ({ facility_id, observed_at: ago(min), wait_minutes: wait, source });

/**
 * A truck creeping up a ~700 m gate queue to fac-1's gate: one point a minute from `startMs`,
 * ~100 m short of the gate until it passes it at +`waitMin` minutes.
 */
function queueTrace(startMs: number, waitMin: number, offsetLat = 0.0063): TrackingPoint[] {
  const pts: TrackingPoint[] = [];
  for (let i = 0; i <= waitMin; i++) {
    const lat = i === waitMin ? GATE.lat : GATE.lat + Math.max(0.0009, offsetLat * (1 - i / waitMin));
    pts.push({ t: new Date(startMs + i * 60_000).toISOString(), lng: GATE.lng, lat, accuracy_m: 8 });
  }
  return pts;
}

// ---------------------------------------------------------------------------------------------
describe('Phase 11 · 1. port / terminal directory', () => {
  it('lists the NY/NJ terminals with source + last-verified date; a stale record is labelled stale', async () => {
    const { app } = setup();
    const res = PortsResponseSchema.parse((await app.inject({ url: '/ports' })).json());
    expect(res).toMatchObject({ directory_version: 'test-ports-1', message: null });
    // The opt-in disclosure comes from the server's config, so it can't drift from what happens.
    expect(res.sharing).toEqual({ enabled: true, zone_radius_m: 2000, max_session_hours: 8, raw_retention_days: 30, message: null });
    expect(res.terminals.map((t) => t.facility_id)).toEqual(['fac-1', 'fac-port-2']); // Port Newark, then Port Elizabeth
    const [newark, elizabeth] = res.terminals;
    expect(newark!.freshness).toMatchObject({ state: 'CURRENT', last_verified_at: '2026-11-01T00:00:00.000Z', source: 'Fixture terminal’s published gate page'.replace('’', "'") });
    expect(newark!.target).toMatchObject({ kind: 'VERIFIED_ENTRANCE', entrance_id: 'fac-1-gate-b' });
    expect(elizabeth!.freshness.state).toBe('STALE');
    expect(elizabeth!.freshness.message).toBe('Terminal info last verified 2026-06-01 (158 days ago) — it may be out of date. Check the terminal’s own notices before you go.');
  });

  it('detail: gate hours and info as published, each move’s target, the terminal’s own page as a link only, cameras by proximity', async () => {
    const { app } = setup();
    const d = TerminalDetailSchema.parse((await app.inject({ url: '/ports/terminals/fac-port-2', headers: { host: 'api.test' } })).json());
    expect(d.gate_hours).toEqual([{ days: ['MON', 'TUE', 'WED', 'THU', 'FRI'], open: '07:00', close: '17:00', note: null }]);
    expect(d.move_targets).toEqual([
      { move_id: 'export-dropoff', target: expect.objectContaining({ kind: 'VERIFIED_ENTRANCE', entrance_id: 'fac-port-2-main' }), note: null },
      { move_id: 'empty-return', target: expect.objectContaining({ kind: 'VERIFIED_ENTRANCE', entrance_id: 'fac-port-2-empties', street: 'Empty Lane' }), note: null },
      {
        move_id: 'chassis-return',
        target: expect.objectContaining({ kind: 'VERIFIED_ENTRANCE', entrance_id: 'fac-port-2-main' }),
        note: 'The chassis return gate isn’t verified yet, so navigation targets the terminal’s verified truck entrance on Fixture Blvd. Follow the terminal’s signs from there.',
      },
    ]);
    // Phase 8 cameras within ports.cameraRadiusM, nearest first, through the camera rights registry:
    // the DO_NOT_USE camera next to the gate never appears; the LINK_ONLY one is a link, no image.
    expect(d.cameras.map((c) => c.camera.id)).toEqual(['mock:south-b', 'fixture-dot:cam-http', 'fixture-link:cam-link', 'mock:north-a']);
    expect(d.cameras.map((c) => c.distance_m)).toEqual([...d.cameras.map((c) => c.distance_m)].sort((a, b) => a - b));
    expect(d.cameras.find((c) => c.camera.id === 'fixture-link:cam-link')!.camera).toMatchObject({ display: 'LINK_ONLY' });
    expect(d.cameras.every((c) => c.distance_m <= loadConfig('test').ports.cameraRadiusM)).toBe(true);
    const newark = TerminalDetailSchema.parse((await app.inject({ url: '/ports/terminals/fac-1' })).json());
    expect(newark.status_link).toEqual({ url: 'https://status.fixture.test/fac-1', label: 'Fixture terminal gate status' });
    expect(newark.cameras).toEqual([]); // nothing registered within 3 km
    expect((await app.inject({ url: '/ports/terminals/fac-2' })).statusCode).toBe(404); // a facility, not a terminal
  });

  it('a directory record whose facility is missing is not listed (ops sees it), and the shipped directory is empty until verified', async () => {
    const { app } = setup({ facilities: [facility] });
    expect(PortsResponseSchema.parse((await app.inject({ url: '/ports' })).json()).terminals.map((t) => t.facility_id)).toEqual(['fac-1']);
    const ops = (await app.inject({ url: '/ports/directory' })).json();
    expect(ops.records).toEqual([
      expect.objectContaining({ facility_id: 'fac-1', facility_found: true }),
      expect.objectContaining({ facility_id: 'fac-port-2', facility_found: false }),
    ]);
    const { TerminalDirectory } = await import('../src/ports/directory.js');
    const shipped = TerminalDirectory.load(loadConfig('pilot').ports.directoryFiles);
    expect(shipped.records).toEqual([]);
    expect(loadConfig('pilot').ports.statusProvider).toBe('none');
  });
});

// ---------------------------------------------------------------------------------------------
describe('Phase 11 · 2. move selection flow (acceptance)', () => {
  it('terminal + move → Know Before You Go → the navigation target is the terminal’s verified entrance', async () => {
    const { app } = setup();
    const profile = await createProfile(app);

    // 1. The driver picks a terminal and a move from the directory.
    const ports = PortsResponseSchema.parse((await app.inject({ url: '/ports' })).json());
    const newark = ports.terminals.find((t) => t.facility_id === 'fac-1')!;
    const move = newark.moves.find((m) => m.direction === 'PICKUP' && m.load === 'LOADED')!;
    expect(move.id).toBe('import-pickup');

    // 2. Know Before You Go, pre-filled for that move.
    const kbyg = DestinationPreviewSchema.parse((await app.inject({ url: `/facilities/fac-1/preview?move=${move.id}` })).json());
    expect(kbyg.target).toEqual({
      kind: 'VERIFIED_ENTRANCE',
      coords: GATE,
      entrance_id: 'fac-1-gate-b',
      street: 'Corbin St',
      message: 'Navigation targets the verified truck entrance on Corbin St, not the street address.',
    });
    expect(kbyg.port).toMatchObject({
      terminal: { facility_id: 'fac-1', port_area: 'PORT_NEWARK', gate_info: expect.stringContaining('TWIC'), freshness: { state: 'CURRENT' } },
      move: { id: 'import-pickup', label: 'Import pickup (loaded)', appointment_required: true, process: expect.stringMatching(/^Appointment required/) },
      target_note: null,
    });
    expect(kbyg.wait).toMatchObject({ status: 'NO_DATA', message: 'No data — we won’t guess.' });

    // 3. The trip: routed (Phase 4) and safety-validated (Phase 5) to THAT entrance, with tolls (Phase 6).
    const res = await app.inject({
      method: 'POST',
      url: '/route',
      headers: auth(),
      payload: { origin, destination_coords: kbyg.target.coords, truck_profile_id: profile.id, departure_time: DEPARTURE, include_tolls: true },
    });
    expect(res.statusCode).toBe(200);
    const route = res.json().routes[0];
    expect(route.destination).toEqual(GATE);
    expect(route.geometry.at(-1)).toEqual([GATE.lng, GATE.lat]);
    expect(['PASS', 'PASS_WITH_WARNINGS']).toContain(route.safety_result.status);
    expect(route.toll.status).toBe('ESTIMATED');
  });

  it('a move with its own verified gate navigates there; an unverified move gate falls back to the terminal’s verified entrance and says so', async () => {
    const { app } = setup();
    const preview = async (q: string) => DestinationPreviewSchema.parse((await app.inject({ url: `/facilities/fac-port-2/preview?move=${q}` })).json());
    expect((await preview('empty-return')).target).toMatchObject({ kind: 'VERIFIED_ENTRANCE', entrance_id: 'fac-port-2-empties', coords: { lng: -74.003, lat: 40.7046 } });
    const chassis = await preview('chassis-return');
    expect(chassis.target).toMatchObject({ kind: 'VERIFIED_ENTRANCE', entrance_id: 'fac-port-2-main' });
    expect(chassis.port!.target_note).toMatch(/^The chassis return gate isn’t verified yet/);
    expect(chassis.port!.terminal.freshness.state).toBe('STALE'); // stale directory data stays labelled in KBYG
    // No move: the terminal itself.
    expect(DestinationPreviewSchema.parse((await app.inject({ url: '/facilities/fac-port-2/preview' })).json()).port).toMatchObject({ move: null });
    expect((await app.inject({ url: '/facilities/fac-1/preview?move=nope' })).json()).toMatchObject({ error: 'BAD_REQUEST' });
    expect((await app.inject({ url: '/facilities/fac-2/preview?move=import-pickup' })).json()).toMatchObject({ error: 'BAD_REQUEST' });
  });
});

// ---------------------------------------------------------------------------------------------
describe('Phase 11 · 3. wait estimates carry their confidence and basis (acceptance)', () => {
  const cfg = loadConfig('test').ports.waits;
  const NOW = new Date(T0);
  const est = (observations: WaitTimeObservation[], corrections: WaitCorrection[] = [], terminalStatus: Parameters<typeof estimateWait>[0]['terminalStatus'] = null) =>
    estimateWait({ facilityId: 'fac-1', observations, corrections, terminalStatus, now: NOW, cfg });
  const estimate = (e: WaitEstimate) => {
    if (e.status !== 'ESTIMATE') throw new Error(`expected an estimate, got ${e.status}`);
    return e;
  };

  it('few observations — two manual reports this morning — are LOW confidence and say so', () => {
    const e = estimate(est([obs(45, 30), obs(80, 50)]));
    expect(e.confidence).toBe('LOW');
    expect(e.basis).toMatchObject({ driver_reports: 2, gps_trips: 0, driver_gate_times: 0, stale: false });
    expect(e.basis_text).toBe('Only 2 driver reports in the last 2 h, newest 45 min ago — too few for a confident estimate, low confidence.');
    expect(estimateHeadline(e)).toMatch(/· Low confidence$/);
  });

  it('stale observations are LOW confidence and labelled old, however many there are', () => {
    const e = estimate(est(Array.from({ length: 12 }, (_, i) => obs(180 + i * 10, 40, 'GEOFENCE_DWELL'))));
    expect(e).toMatchObject({ confidence: 'LOW', basis: { stale: true, gps_trips: 12, window_minutes: cfg.staleWindowMinutes } });
    expect(e.basis_text).toMatch(/old reports, low confidence\.$/);
  });

  it('ample fresh observations are NOT low confidence', () => {
    const e = estimate(est(Array.from({ length: 12 }, (_, i) => obs(5 + i * 8, 30 + (i % 4) * 5, 'GEOFENCE_DWELL'))));
    expect(e.confidence).toBe('HIGH');
    expect(e.basis_text).toBe('From 12 DrayVision trips in the last 2 h, newest 5 min ago.');
    expect(e.minutes.typical).toBeGreaterThan(0);
    expect(estimateHeadline(e)).toMatch(/^About \d+ min wait \(\d+–\d+\) · High confidence$/);
    // In between: a few fresh gate times → MEDIUM.
    expect(est([obs(10, 25, 'DRIVER_GATE_TIMES'), obs(20, 35, 'DRIVER_GATE_TIMES'), obs(35, 30, 'DRIVER_GATE_TIMES'), obs(50, 40, 'DRIVER_GATE_TIMES')])).toMatchObject({ confidence: 'MEDIUM' });
    // Many, but none recent: not HIGH.
    expect(est(Array.from({ length: 12 }, (_, i) => obs(70 + i * 4, 30, 'GEOFENCE_DWELL')))).toMatchObject({ confidence: 'LOW' });
  });

  it('k-anonymity: fewer than ports.waits.minGpsTrips GPS trips are never shown (one trip is one driver’s wait)', () => {
    expect(est([obs(5, 30, 'GEOFENCE_DWELL'), obs(9, 35, 'GEOFENCE_DWELL')])).toMatchObject({ status: 'NO_DATA' });
    const three = estimate(est([obs(5, 30, 'GEOFENCE_DWELL'), obs(9, 35, 'GEOFENCE_DWELL'), obs(14, 40, 'GEOFENCE_DWELL')]));
    expect(three.basis.gps_trips).toBe(3);
  });

  it('manual corrections from drivers on site lower the confidence, open the range, and are named in the estimate', () => {
    const base = Array.from({ length: 10 }, (_, i) => obs(10 + i * 5, 30, 'DRIVER_GATE_TIMES'));
    expect(est(base)).toMatchObject({ confidence: 'HIGH' });
    const stopped = estimate(est(base, [{ facility_id: 'fac-1', at: ago(3), kind: 'STOPPED' }]));
    expect(stopped).toMatchObject({ confidence: 'MEDIUM', minutes: { high: null }, basis: { corrections: { stopped: 1, moving_fast: 0 } } });
    expect(stopped.corrections_text).toBe('1 driver on site said the gate is stopped (latest 3 min ago) — the wait may be longer.');
    expect(estimateHeadline(stopped)).toMatch(/min or more\) · Medium confidence$/);
    const fast = estimate(est(base, [{ facility_id: 'fac-1', at: ago(2), kind: 'MOVING_FAST' }]));
    expect(fast.minutes.low).toBe(0);
    // A correction OLDER than the newest observation is already reflected in it.
    expect(est(base, [{ facility_id: 'fac-1', at: ago(30), kind: 'STOPPED' }])).toMatchObject({ confidence: 'HIGH', corrections_text: null });
  });

  it('a terminal’s own published wait (lowest trust) alone is LOW; nothing at all is NO_DATA — never a guess', () => {
    const status = { as_of: ago(10), gate: 'DELAYED' as const, wait_minutes: 50, text: 'Gate delays', attribution: 'Fixture terminal' };
    const e = estimate(est([], [], status));
    expect(e).toMatchObject({ confidence: 'LOW', minutes: { typical: 50 }, basis: { terminal_status: true } });
    expect(e.basis_text).toMatch(/^From the terminal’s published status/);
    expect(est([])).toEqual({ status: 'NO_DATA', facility_id: 'fac-1', message: 'No data — we won’t guess.', corrections_text: null, terminal_status: null, as_of: NOW.toISOString() });
  });

  it('the schema refuses a bare number: an estimate without confidence and basis does not validate', () => {
    expect(WaitEstimateSchema.safeParse({ status: 'ESTIMATE', facility_id: 'fac-1', minutes: { typical: 30, low: 25, high: 40 }, as_of: NOW.toISOString() }).success).toBe(false);
  });

  it('every API surface shows the estimate with confidence and basis: /ports, /wait, KBYG, report replies', async () => {
    const { app, ctx } = setup({ waits: Array.from({ length: 12 }, (_, i) => obs(5 + i * 8, 35, 'GEOFENCE_DWELL')) });
    (ctx.ports.status as MockTerminalStatus).set('fac-port-2', { as_of: ago(5), gate: 'OPEN', wait_minutes: 20, text: 'Gates open', attribution: 'Fixture terminal status (not a real feed)' });
    const all: WaitEstimate[] = [];
    all.push(...PortsResponseSchema.parse((await app.inject({ url: '/ports' })).json()).terminals.map((t) => t.wait));
    all.push(WaitEstimateSchema.parse((await app.inject({ url: '/ports/terminals/fac-1/wait' })).json()));
    all.push(DestinationPreviewSchema.parse((await app.inject({ url: '/facilities/fac-1/preview?move=empty-return' })).json()).wait!);
    all.push(PortReportResultSchema.parse((await app.inject({ method: 'POST', url: '/ports/terminals/fac-1/wait-reports', headers: auth(), payload: { wait_minutes: 40, ...parked } })).json()).wait);
    expect(all).toHaveLength(5);
    for (const e of all) {
      expect(e.status).toBe('ESTIMATE');
      if (e.status === 'ESTIMATE') {
        expect(['HIGH', 'MEDIUM', 'LOW']).toContain(e.confidence);
        expect(e.basis_text.length).toBeGreaterThan(10);
      }
    }
    expect(all[0]).toMatchObject({ facility_id: 'fac-1', confidence: 'HIGH' });
    expect(all[1]).toMatchObject({ facility_id: 'fac-port-2', confidence: 'LOW', basis: { terminal_status: true } });
  });
});

// ---------------------------------------------------------------------------------------------
describe('Phase 11 · 3b. driver reports: gate taps, wait reports, corrections', () => {
  const post = (app: ReturnType<typeof setup>['app'], path: string, body: Record<string, unknown>, account = ACCOUNT, terminal = 'fac-1') =>
    app.inject({ method: 'POST', url: `/ports/terminals/${terminal}/${path}`, headers: auth(account), payload: body });

  it('arrived → cleared becomes ONE anonymous gate time; the raw pair is deleted; parked only', async () => {
    const { app, store, advanceMin } = setup();
    expect((await post(app, 'gate-events', { kind: 'ARRIVED_AT_GATE', vehicle_state: 'MOVING' })).json()).toMatchObject({ error: 'NOT_PARKED' });
    const arrived = await post(app, 'gate-events', { kind: 'ARRIVED_AT_GATE', ...parked });
    expect(arrived.statusCode).toBe(201);
    expect(store.rawCounts().arrivals).toBe(1);
    advanceMin(42);
    const cleared = PortReportResultSchema.parse((await post(app, 'gate-events', { kind: 'CLEARED_GATE', ...parked })).json());
    expect(cleared).toMatchObject({ recorded: true, message: expect.stringContaining('42 min') });
    const stored = await store.observations(['fac-1'], new Date(0));
    // Facility, time rounded down to 5 min, minutes, source — nothing that names the driver.
    expect(stored).toEqual([{ facility_id: 'fac-1', observed_at: '2026-11-06T12:40:00.000Z', wait_minutes: 42, source: 'DRIVER_GATE_TIMES' }]);
    expect(store.rawCounts().arrivals).toBe(0);
    // "Cleared" without an arrival records nothing.
    expect(PortReportResultSchema.parse((await post(app, 'gate-events', { kind: 'CLEARED_GATE', ...parked }, OTHER_ACCOUNT)).json())).toMatchObject({ recorded: false });
  });

  it('one driver counts once per terminal per estimate window; other drivers count', async () => {
    const { app, store } = setup();
    expect((await post(app, 'wait-reports', { wait_minutes: 35, ...parked })).statusCode).toBe(201);
    const again = PortReportResultSchema.parse((await post(app, 'wait-reports', { wait_minutes: 90, ...parked })).json());
    expect(again).toMatchObject({ recorded: false, message: expect.stringMatching(/already added a wait/) });
    expect((await post(app, 'wait-reports', { wait_minutes: 30, ...parked }, OTHER_ACCOUNT)).statusCode).toBe(201);
    expect((await store.observations(['fac-1'], new Date(0))).map((o) => o.wait_minutes)).toEqual([35, 30]);
    expect((await post(app, 'wait-reports', { wait_minutes: 9999, ...parked }, 'drv-z')).statusCode).toBe(400);
    expect((await post(app, 'wait-reports', { wait_minutes: 20, ...parked }, ACCOUNT, 'fac-2')).statusCode).toBe(404); // not a terminal
  });

  it('a correction on site changes the estimate visibly; one per driver per correction window', async () => {
    const { app } = setup({ waits: Array.from({ length: 10 }, (_, i) => obs(10 + i * 5, 30, 'DRIVER_GATE_TIMES')) });
    const r = PortReportResultSchema.parse((await post(app, 'wait-corrections', { kind: 'STOPPED', ...parked })).json());
    expect(r.recorded).toBe(true);
    expect(r.wait).toMatchObject({ status: 'ESTIMATE', confidence: 'MEDIUM', minutes: { high: null }, corrections_text: expect.stringMatching(/^1 driver on site said the gate is stopped/) });
    expect(PortReportResultSchema.parse((await post(app, 'wait-corrections', { kind: 'MOVING_FAST', ...parked })).json()).recorded).toBe(false);
  });

  it('per-day limits per driver (429)', async () => {
    const { app } = setup({ config: { ports: { limits: { gateEvents: 2 } } } });
    for (let i = 0; i < 2; i++) expect((await post(app, 'gate-events', { kind: 'ARRIVED_AT_GATE', ...parked })).statusCode).toBe(201);
    expect((await post(app, 'gate-events', { kind: 'ARRIVED_AT_GATE', ...parked })).json()).toMatchObject({ error: 'RATE_LIMITED' });
  });

  it('rights first: with the contributor licence unverified (pilot / prod) nothing is collected and no driver data is shown', async () => {
    const { app, store } = setup({ config: { rights: { allowUnverified: false } }, waits: [obs(5, 30)] });
    expect((await post(app, 'wait-reports', { wait_minutes: 30, ...parked })).statusCode).toBe(451);
    expect((await post(app, 'gate-events', { kind: 'ARRIVED_AT_GATE', ...parked })).statusCode).toBe(451);
    expect((await app.inject({ method: 'POST', url: '/port-tracking/sessions', headers: auth(), payload: { terminal_id: 'fac-1', consent: true } })).statusCode).toBe(451);
    expect(WaitEstimateSchema.parse((await app.inject({ url: '/ports/terminals/fac-1/wait' })).json())).toMatchObject({ status: 'NO_DATA' });
    expect(await store.observations(['fac-1'], new Date(0))).toHaveLength(1); // only the seed
    expect(PortsResponseSchema.parse((await app.inject({ url: '/ports' })).json()).sharing).toMatchObject({ enabled: false, message: expect.stringMatching(/switched off/) });
  });
});

// ---------------------------------------------------------------------------------------------
describe('Phase 11 · 3c. opt-in GPS for one trip', () => {
  const start = (app: ReturnType<typeof setup>['app'], account = ACCOUNT, body: Record<string, unknown> = { terminal_id: 'fac-1', move_id: 'import-pickup', consent: true }) =>
    app.inject({ method: 'POST', url: '/port-tracking/sessions', headers: auth(account), payload: body });
  const send = (app: ReturnType<typeof setup>['app'], id: string, points: TrackingPoint[], account = ACCOUNT) =>
    app.inject({ method: 'POST', url: `/port-tracking/sessions/${id}/points`, headers: auth(account), payload: { points } });

  it('starts only with explicit consent, for one terminal; the session shows times + zone, never points', async () => {
    const { app } = setup();
    expect((await start(app, ACCOUNT, { terminal_id: 'fac-1' })).statusCode).toBe(400); // no consent, no session
    expect((await start(app, ACCOUNT, { terminal_id: 'fac-1', consent: false })).statusCode).toBe(400);
    const res = await start(app);
    expect(res.statusCode).toBe(201);
    const s = TrackingSessionSchema.parse(res.json());
    expect(Object.keys(res.json()).sort()).toEqual(['expires_at', 'id', 'message', 'started_at', 'state', 'terminal_id', 'zone']);
    expect(s).toMatchObject({ state: 'ACTIVE', terminal_id: 'fac-1', zone: { center: GATE, radius_m: 2000 }, expires_at: '2026-11-06T20:00:00.000Z' });
    expect(s.message).toMatch(/Only positions within 1\.2 mi \(2 km\) of the gate leave your phone, and only the wait time is kept/);
    expect(CurrentTrackingSchema.parse((await app.inject({ url: '/port-tracking/sessions/current', headers: auth() })).json()).session!.id).toBe(s.id);
    expect(CurrentTrackingSchema.parse((await app.inject({ url: '/port-tracking/sessions/current', headers: auth(OTHER_ACCOUNT) })).json()).session).toBeNull();
  });

  it('points outside the zone or the session’s time are discarded; stopping turns the trip into one anonymous gate wait', async () => {
    const { app, store, advanceMin, now } = setup();
    const s = TrackingSessionSchema.parse((await start(app)).json());
    advanceMin(40);
    const far = { t: ago(-5), lng: -73.95, lat: 40.75, accuracy_m: 10 }; // Manhattan: outside the 2 km zone
    const before = { t: ago(10), lng: GATE.lng, lat: GATE.lat, accuracy_m: 10 }; // before the session started
    const trace = queueTrace(T0 + 5 * 60_000, 30);
    const ack = TrackingPointsAckSchema.parse((await send(app, s.id, [...trace, far, before])).json());
    expect(ack).toEqual({ accepted: trace.length, discarded: 2 });
    expect(store.rawCounts().points).toBe(trace.length);
    const stop = TrackingStopResultSchema.parse((await app.inject({ method: 'POST', url: `/port-tracking/sessions/${s.id}/stop`, headers: auth() })).json());
    expect(stop).toMatchObject({ state: 'STOPPED', contributed: true });
    expect(await store.observations(['fac-1'], new Date(0))).toEqual([{ facility_id: 'fac-1', observed_at: '2026-11-06T12:35:00.000Z', wait_minutes: 30, source: 'GEOFENCE_DWELL' }]);
    // Stopped means stopped: nothing more is accepted.
    expect((await send(app, s.id, queueTrace(now(), 3))).json()).toMatchObject({ error: 'TRACKING_ENDED' });
    // A lone trip is one driver's wait: not shown until minGpsTrips trips are in the window.
    expect(WaitEstimateSchema.parse((await app.inject({ url: '/ports/terminals/fac-1/wait' })).json())).toMatchObject({ status: 'NO_DATA' });
  });

  it('three drivers’ trips make a GPS estimate (k-anonymity met)', async () => {
    const { app, advanceMin } = setup();
    for (const [i, account] of ['drv-1', 'drv-2', 'drv-3'].entries()) {
      const s = TrackingSessionSchema.parse((await start(app, account)).json());
      advanceMin(40);
      expect((await send(app, s.id, queueTrace(T0 + i * 40 * 60_000 + 60_000, 25 + i * 5), account)).statusCode).toBe(200);
      expect(TrackingStopResultSchema.parse((await app.inject({ method: 'POST', url: `/port-tracking/sessions/${s.id}/stop`, headers: auth(account) })).json()).contributed).toBe(true);
    }
    const e = WaitEstimateSchema.parse((await app.inject({ url: '/ports/terminals/fac-1/wait' })).json());
    expect(e).toMatchObject({ status: 'ESTIMATE', basis: { gps_trips: 3 } });
  });

  it('a trip that never reaches the gate contributes nothing; a session stops on its own at its expiry', async () => {
    const { app, ctx, store, advanceMin } = setup();
    const s = TrackingSessionSchema.parse((await start(app)).json());
    // Only queue points, never through the gate.
    await send(app, s.id, queueTrace(T0 + 60_000, 30).slice(0, 10));
    advanceMin(8 * 60 + 1);
    const report = await ctx.ports.maintenance();
    expect(report).toMatchObject({ sessions_expired: 1, observations_from_expired: 0 });
    expect(await store.observations(['fac-1'], new Date(0))).toEqual([]);
    expect((await send(app, s.id, queueTrace(T0, 3))).json()).toMatchObject({ error: 'TRACKING_ENDED' });
    expect(CurrentTrackingSchema.parse((await app.inject({ url: '/port-tracking/sessions/current', headers: auth() })).json()).session).toBeNull();
  });

  it('raw points, sessions and arrivals are deleted after ports.tracking.rawRetentionDays; anonymous observations stay', async () => {
    const { app, ctx, store, advanceMin } = setup();
    const s = TrackingSessionSchema.parse((await start(app)).json());
    advanceMin(40);
    await send(app, s.id, queueTrace(T0 + 60_000, 30));
    await app.inject({ method: 'POST', url: `/port-tracking/sessions/${s.id}/stop`, headers: auth() });
    await app.inject({ method: 'POST', url: '/ports/terminals/fac-1/gate-events', headers: auth(OTHER_ACCOUNT), payload: { kind: 'ARRIVED_AT_GATE', ...parked } });
    expect(store.rawCounts()).toEqual({ sessions: 1, points: 31, arrivals: 1 });
    // An arrival that can never pair (older than the longest wait) goes at the next run.
    advanceMin(loadConfig('test').ports.waits.maxWaitMinutes + 1);
    expect(await ctx.ports.maintenance()).toMatchObject({ raw_gate_events_purged: 1, raw_sessions_purged: 0 });
    advanceMin(30 * 24 * 60);
    expect(await ctx.ports.maintenance()).toMatchObject({ raw_sessions_purged: 1, raw_points_purged: 31 });
    expect(store.rawCounts()).toEqual({ sessions: 0, points: 0, arrivals: 0 });
    expect(await store.observations(['fac-1'], new Date(0))).toHaveLength(1);
    expect(loadConfig('pilot').ports.tracking.rawRetentionDays).toBe(30);
    expect(() => loadConfig('test', { ports: { tracking: { rawRetentionDays: 90 } } })).toThrow();
  });

  it('the dwell is measured from joining the queue to passing the gate, and needs enough points', () => {
    const cfg = { queueRadiusM: 800, gateRadiusM: 75, minPoints: 3, maxWaitMinutes: 600 };
    const trace = queueTrace(T0, 20).map((p) => ({ ...p, accuracy_m: p.accuracy_m ?? null }));
    expect(gateDwell(trace, GATE, cfg)).toEqual({ wait_minutes: 20, gate_at: new Date(T0 + 20 * 60_000).toISOString() });
    expect(gateDwell(trace.slice(0, 15), GATE, cfg)).toBeNull(); // never through the gate
    expect(gateDwell([trace[0]!, trace.at(-1)!], GATE, cfg)).toBeNull(); // too few points
  });
});

// ---------------------------------------------------------------------------------------------
describe('Phase 11 · 4. privacy (acceptance)', () => {
  /** A trace with coordinates no fixture uses, so any leak is unambiguous. */
  const MARK = { lng: -74.0998765, lat: 40.6701234 };

  it('no endpoint returns an individual driver’s trace: every GET route, called with every id, leaks no point', async () => {
    const { app, routes, advanceMin } = setup();
    await createProfile(app);
    const s = TrackingSessionSchema.parse((await app.inject({ method: 'POST', url: '/port-tracking/sessions', headers: auth(), payload: { terminal_id: 'fac-1', consent: true } })).json());
    advanceMin(15);
    const marked = queueTrace(T0 + 60_000, 12).map((p, i) => ({ ...p, lng: MARK.lng + i * 1e-7, lat: MARK.lat + (p.lat - GATE.lat) }));
    expect((await app.inject({ method: 'POST', url: `/port-tracking/sessions/${s.id}/points`, headers: auth(), payload: { points: marked } })).json().accepted).toBe(marked.length);
    await app.inject({ method: 'POST', url: '/ports/terminals/fac-1/gate-events', headers: auth(), payload: { kind: 'ARRIVED_AT_GATE', ...parked } });

    // Every GET route the API has, each path parameter filled with every id that exists.
    const gets = routes.filter((r) => (Array.isArray(r.method) ? r.method : [r.method]).includes('GET')).map((r) => r.url);
    expect(gets.length).toBeGreaterThan(30);
    const ids: Record<string, string[]> = {
      id: [s.id, 'fac-1', 'fac-port-2', ACCOUNT],
      facilityId: ['fac-1'],
      entranceId: ['fac-1-gate-b'],
      accountId: [ACCOUNT],
      provider: ['mock'],
      z: ['14'],
      x: ['4823'],
      y: ['6160'],
      '*': ['style.json'],
    };
    const expand = (url: string): string[] => {
      const m = /:([A-Za-z]+)|\*/.exec(url);
      if (!m) return [url];
      const key = m[1] ?? '*';
      return (ids[key] ?? ['x']).flatMap((v) => expand(url.replace(m[0], encodeURIComponent(v))));
    };
    const pointTimes = marked.map((p) => p.t);
    let called = 0;
    for (const path of gets.flatMap(expand)) {
      for (const headers of [auth(), { ...auth(), 'x-ops-token': 'ops' }]) {
        const res = await app.inject({ url: path.includes('?') ? path : `${path}?bbox=-75,40,-73,41&facility_id=fac-1&subject_id=${s.id}`, headers });
        called++;
        const body = res.body;
        expect(body, `${path} leaks a trace longitude`).not.toContain('-74.09987');
        expect(body, `${path} leaks a trace latitude`).not.toMatch(/40\.6701[23]/);
        for (const t of pointTimes) expect(body, `${path} leaks a point timestamp`).not.toContain(t);
      }
    }
    expect(called).toBeGreaterThan(60);
    // And there is no route for reading points at all: the only points route is the driver's own upload.
    expect(routes.filter((r) => r.url.includes('points')).map((r) => [r.method, r.url])).toEqual([['POST', '/port-tracking/sessions/:id/points']]);
  });

  it('a session is visible and stoppable only by its own driver (404 for anyone else)', async () => {
    const { app } = setup();
    const s = TrackingSessionSchema.parse((await app.inject({ method: 'POST', url: '/port-tracking/sessions', headers: auth(), payload: { terminal_id: 'fac-1', consent: true } })).json());
    expect((await app.inject({ method: 'POST', url: `/port-tracking/sessions/${s.id}/stop`, headers: auth(OTHER_ACCOUNT) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/port-tracking/sessions/${s.id}/points`, headers: auth(OTHER_ACCOUNT), payload: { points: queueTrace(T0, 3) } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/port-tracking/sessions/${s.id}/stop`, headers: auth() })).statusCode).toBe(200);
  });

  it('what is kept for estimates has no field that could name a driver', async () => {
    const { app, store, advanceMin } = setup();
    await app.inject({ method: 'POST', url: '/ports/terminals/fac-1/wait-reports', headers: auth(), payload: { wait_minutes: 33, ...parked } });
    await app.inject({ method: 'POST', url: '/ports/terminals/fac-1/wait-corrections', headers: auth(), payload: { kind: 'STOPPED', ...parked } });
    advanceMin(1);
    const [o] = await store.observations(['fac-1'], new Date(0));
    expect(Object.keys(o!).sort()).toEqual(['facility_id', 'observed_at', 'source', 'wait_minutes']);
    const [c] = await store.corrections(['fac-1'], new Date(0));
    expect(Object.keys(c!).sort()).toEqual(['at', 'facility_id', 'kind']);
  });
});

// ---------------------------------------------------------------------------------------------
describe('Phase 11 · 4b. opt-out (acceptance): a driver who never enabled tracking contributes no observations', () => {
  it('driving to the terminal, planning, previewing and reporting hazards there creates no wait observation', async () => {
    const { app, store, advanceMin } = setup();
    const profile = await createProfile(app);
    // A whole trip to the gate, with the driver's position sent everywhere the app sends it.
    await app.inject({ url: '/ports' });
    await app.inject({ url: '/facilities/fac-1/preview?move=import-pickup' });
    for (const at of [origin, { lng: GATE.lng, lat: GATE.lat + 0.005 }, GATE]) {
      const r = await app.inject({ method: 'POST', url: '/route', headers: auth(), payload: { origin: at, destination_coords: GATE, truck_profile_id: profile.id, departure_time: DEPARTURE, reason: 'reroute' } });
      expect(r.statusCode).toBe(200);
      await app.inject({ url: `/traffic?bbox=${at.lng - 0.01},${at.lat - 0.01},${at.lng + 0.01},${at.lat + 0.01}` });
      await app.inject({ method: 'POST', url: '/cameras/corridor', payload: { geometry: [[at.lng, at.lat], [GATE.lng, GATE.lat]] } });
      advanceMin(15);
    }
    await app.inject({ method: 'POST', url: '/hazard-reports', headers: auth(), payload: { type: 'LOW_CLEARANCE', location: GATE, description: 'Gate canopy looks low', vehicle_state: 'PARKED' } });
    expect(await store.observations(['fac-1'], new Date(0))).toEqual([]);
    expect(store.rawCounts()).toEqual({ sessions: 0, points: 0, arrivals: 0 });
    expect(CurrentTrackingSchema.parse((await app.inject({ url: '/port-tracking/sessions/current', headers: auth() })).json()).session).toBeNull();
  });

  it('there is no way to send positions without the driver’s own session: unknown session → 404, nothing stored', async () => {
    const { app, store } = setup();
    const res = await app.inject({ method: 'POST', url: '/port-tracking/sessions/not-a-session/points', headers: auth(), payload: { points: queueTrace(T0, 20) } });
    expect(res.statusCode).toBe(404);
    expect(store.rawCounts().points).toBe(0);
    expect(await store.observations(['fac-1'], new Date(0))).toEqual([]);
  });
});
