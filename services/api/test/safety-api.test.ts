import {
  HazardReportListSchema,
  HazardReportSchema,
  RouteResponseSchema,
  SafetyReplayResponseSchema,
  SafetyValidationLogSchema,
  type LngLat,
} from '@drayvision/shared';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/index.js';
import { activate, datasetOf, RestrictionDatasets } from '../src/safety/dataset.js';
import { buildDataset } from '../src/safety/ingest/build.js';
import { reviewedRecords } from '../src/safety/ingest/reviewed.js';
import type { ValidationLogStore } from '../src/safety/log.js';
import { auth, createProfile, DEPARTURE, destination, engineWith, hazard, origin, testApp } from './helpers.js';

type App = ReturnType<typeof testApp>['app'];
const plan = (app: App, profileId: string, over: object = {}) =>
  app.inject({ method: 'POST', url: '/route', headers: auth(), payload: { origin, destination_coords: destination, truck_profile_id: profileId, departure_time: DEPARTURE, ...over } });
const at = (p: LngLat): [number, number] => [p.lng, p.lat];
const direct: Array<[number, number]> = [at(origin), at(destination)];
const detour: Array<[number, number]> = [at(origin), [-73.99, 40.705], at(destination)];
const farDetour: Array<[number, number]> = [at(origin), [-73.98, 40.705], at(destination)];
const onDirect = { lng: -74.0, lat: 40.705 };

// A structure below a 13'6" rig, as a state DOT inventory records it.
const lowBridge = hazard({
  id: 'nbi-ny-test-under',
  type: 'LOW_CLEARANCE',
  value: 3.9,
  location: onDirect,
  description: 'TEST ST over TEST PKWY: clearance under the structure',
  provenance: {
    source_id: 'fhwa-nbi-ny',
    source_name: 'FHWA National Bridge Inventory (NYSDOT submission)',
    source_kind: 'STATE_DOT',
    source_date: '2024-10-01',
    dataset_version: 'NBI 2025 delimited (NY25.txt)',
    source_record_id: '000000001000040',
    retrieved_at: '2026-11-30T21:21:52Z',
    url: 'https://www.fhwa.dot.gov/bridge/nbi/2025/delimited/NY25.txt',
    rights_id: 'fhwa-nbi',
  },
});

describe('acceptance: a route forced over a below-profile clearance is rejected and the rejection logged', () => {
  it('REJECTs it, never offers it, and logs the hazard with its source and dataset version', async () => {
    const { app, ctx } = testApp({ providers: { routing: engineWith(direct) }, restrictions: [lowBridge] });
    const p = await createProfile(app); // 13'6" rig
    const body = RouteResponseSchema.parse((await plan(app, p.id)).json());
    expect(body.routes).toEqual([]);
    expect(body.outcome).toBe('NO_VERIFIED_SAFE_ROUTE');
    const rejected = body.rejected[0]!;
    expect(rejected.safety_result.status).toBe('REJECT');

    const logs = await ctx.validations.byRoute(rejected.route_id);
    expect(logs).toHaveLength(1);
    const log = SafetyValidationLogSchema.parse(logs[0]);
    expect(log).toMatchObject({
      route_id: rejected.route_id,
      candidate_index: 0,
      reason: 'initial',
      restrictions_version: 'test-restrictions-1',
      profile: { truck_profile_id: p.id, truck_profile_version: 1, height_m: 4.11 },
      result: { status: 'REJECT', validation_id: rejected.safety_result.validation_id },
    });
    expect(log.result.violations).toEqual([
      expect.objectContaining({
        hazard_id: 'nbi-ny-test-under',
        type: 'LOW_CLEARANCE',
        source: expect.objectContaining({ source_name: 'FHWA National Bridge Inventory (NYSDOT submission)', source_record_id: '000000001000040', source_date: '2024-10-01' }),
      }),
    ]);
    expect(log.geometry).toEqual(direct);
  });

  it('every validation — pass or reject — is logged under its route_id (ops endpoint)', async () => {
    const { app } = testApp({ providers: { routing: engineWith(direct, detour) }, restrictions: [lowBridge] });
    const body = RouteResponseSchema.parse((await plan(app, (await createProfile(app)).id)).json());
    for (const id of [body.rejected[0]!.route_id, body.routes[0]!.route_id]) {
      const r = (await app.inject({ url: `/safety/validations?route_id=${id}` })).json();
      expect(r.validations).toHaveLength(1);
    }
    expect((await app.inject({ url: `/safety/validations?route_id=${body.routes[0]!.route_id}` })).json().validations[0].result.status).toBe('PASS');
  });

  it('a disputed route replays against the exact dataset that judged it, even after the data changed', async () => {
    const { app, ctx } = testApp({ providers: { routing: engineWith(direct) }, restrictions: [lowBridge] });
    const p = await createProfile(app);
    const rejected = RouteResponseSchema.parse((await plan(app, p.id)).json()).rejected[0]!;

    // The bridge is rebuilt: a new dataset version retires the record. The old version stays on disk.
    const oldDs = ctx.data.restrictions.current;
    const newDs = datasetOf([{ ...lowBridge, retired: true }], 'test-restrictions-2', ctx.config.safety);
    ctx.data.restrictions = RestrictionDatasets.of(newDs, [oldDs]);

    const replay = SafetyReplayResponseSchema.parse(
      (await app.inject({ method: 'POST', url: '/safety/replay', payload: { validation_id: rejected.safety_result.validation_id } })).json(),
    );
    expect(replay).toMatchObject({ identical: true, restrictions_version: 'test-restrictions-1', route_id: rejected.route_id, replayed: { status: 'REJECT' } });
    // …while the same route today, against the new data, passes.
    const today = (await app.inject({ method: 'POST', url: '/safety/validate', headers: auth(), payload: { geometry: direct, truck_profile_id: p.id } })).json();
    expect(today.safety_result).toMatchObject({ status: 'PASS', restrictions_version: 'test-restrictions-2' });
  });

  it('a replay whose dataset version is gone says so instead of guessing', async () => {
    const { app, ctx } = testApp({ providers: { routing: engineWith(direct) }, restrictions: [lowBridge] });
    const rejected = RouteResponseSchema.parse((await plan(app, (await createProfile(app)).id)).json()).rejected[0]!;
    ctx.data.restrictions = new RestrictionDatasets(datasetOf([], 'test-restrictions-9', ctx.config.safety));
    const res = await app.inject({ method: 'POST', url: '/safety/replay', payload: { validation_id: rejected.safety_result.validation_id } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('DATASET_VERSION_UNAVAILABLE');
  });

  it('if the validation cannot be logged, no route is served', async () => {
    const { app, ctx } = testApp({ providers: { routing: engineWith(detour) } });
    const broken: ValidationLogStore = { record: async () => Promise.reject(new Error('db down')), get: async () => null, byRoute: async () => [], summary: async () => ({ validations: 0, rejections: 0, top_hazards: [] }) };
    ctx.validations = broken;
    const res = await plan(app, (await createProfile(app)).id);
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe('SAFETY_LOG_UNAVAILABLE');
  });

  it('replay and the log are ops-only outside dev/test', async () => {
    const { app } = testApp({ config: { environment: 'pilot' } as never, env: { OPS_TOKEN: 's3cret' } });
    expect((await app.inject({ method: 'POST', url: '/safety/replay', payload: { validation_id: 'x' } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/safety/validations?route_id=x' })).statusCode).toBe(401);
  });
});

describe('REJECT: try the alternates in order; if all reject, "no verified safe route found"', () => {
  it('promotes the first safe alternate, in engine order', async () => {
    const { app } = testApp({ providers: { routing: engineWith(direct, detour, farDetour) }, restrictions: [lowBridge] });
    const body = RouteResponseSchema.parse((await plan(app, (await createProfile(app)).id)).json());
    expect(body).toMatchObject({ outcome: 'ROUTES', primary_rejected: true, message: null });
    expect(body.routes.map((r) => r.candidate_index)).toEqual([1, 2]);
    expect(body.blocking_hazards.map((h) => h.hazard_id)).toEqual(['nbi-ny-test-under']);
  });

  it('when every candidate is rejected: no route at all, the hazards listed, and nothing "with a warning"', async () => {
    const second = hazard({ id: 'posted-1', type: 'UNKNOWN_WEIGHT_LIMIT', location: { lng: -73.99, lat: 40.705 }, description: 'posted bridge' });
    const { app } = testApp({ providers: { routing: engineWith(direct, detour) }, restrictions: [lowBridge, second] });
    const res = await plan(app, (await createProfile(app)).id);
    expect(res.statusCode).toBe(200);
    const body = RouteResponseSchema.parse(res.json());
    expect(body.outcome).toBe('NO_VERIFIED_SAFE_ROUTE');
    expect(body.routes).toEqual([]);
    expect(body.message).toMatch(/No verified safe route found for your 13′5″/);
    expect(body.blocking_hazards.map((h) => [h.hazard_id, h.candidate_indexes])).toEqual([
      ['nbi-ny-test-under', [0]],
      ['posted-1', [1]],
    ]);
    expect(body.blocking_hazards[0]).toMatchObject({ source_name: 'FHWA National Bridge Inventory (NYSDOT submission)', source_date: '2024-10-01' });
    // Rejected candidates carry no geometry: there is nothing the app could draw "with a warning".
    for (const r of body.rejected) expect(r).not.toHaveProperty('geometry');
  });

  it('an unknown-clearance structure on the only route produces REJECT, not PASS', async () => {
    const unknown = hazard({ id: 'u-1', type: 'UNKNOWN_CLEARANCE', location: onDirect, description: 'road under, clearance not recorded' });
    const { app } = testApp({ providers: { routing: engineWith(direct) }, restrictions: [unknown] });
    const body = RouteResponseSchema.parse((await plan(app, (await createProfile(app, { height_m: 2.9 })).id)).json());
    expect(body.outcome).toBe('NO_VERIFIED_SAFE_ROUTE');
    expect(body.rejected[0]!.safety_result.violations[0]!.reason).toMatch(/unknown clearance/i);
  });

  it('does not price tolls for routes it will never show', async () => {
    const { app, ctx } = testApp({ providers: { routing: engineWith(direct, detour) }, restrictions: [lowBridge] });
    await plan(app, (await createProfile(app)).id, { include_tolls: true });
    expect(ctx.meter.snapshot().calls.tolls ?? 0).toBe(1); // the safe alternate only
  });
});

describe('driver hazard reports: input, not truth', () => {
  const report = { kind: 'WRONG_CLEARANCE', location: onDirect, observed_clearance_m: 3.7, note: 'sign says 12\'2"', vehicle_state: 'PARKED' };

  it('can only be filed while parked', async () => {
    const { app } = testApp();
    const moving = await app.inject({ method: 'POST', url: '/hazard-reports', headers: auth(), payload: { ...report, vehicle_state: 'MOVING' } });
    expect(moving.statusCode).toBe(409);
    expect(moving.json().error).toBe('REPORT_NOT_PARKED');
    const missing = await app.inject({ method: 'POST', url: '/hazard-reports', headers: auth(), payload: { ...report, vehicle_state: undefined } });
    expect(missing.statusCode).toBe(409);
    const ok = await app.inject({ method: 'POST', url: '/hazard-reports', headers: auth(), payload: report });
    expect(ok.statusCode).toBe(201);
    expect(HazardReportSchema.parse(ok.json())).toMatchObject({ status: 'SUBMITTED', kind: 'WRONG_CLEARANCE', acknowledgement: null });
  });

  it('validates each kind (a wrong clearance says what is posted; an unsafe instruction names the route)', async () => {
    const { app } = testApp();
    const post = (p: object) => app.inject({ method: 'POST', url: '/hazard-reports', headers: auth(), payload: { ...report, ...p } });
    expect((await post({ observed_clearance_m: undefined })).statusCode).toBe(400);
    expect((await post({ kind: 'UNSAFE_INSTRUCTION' })).statusCode).toBe(400);
    expect((await post({ kind: 'UNSAFE_INSTRUCTION', route_id: 'r-1', maneuver_index: 3 })).statusCode).toBe(201);
  });

  it('is rate-limited per account per day (config)', async () => {
    const { app } = testApp({ config: { hazardReports: { maxPerAccountPerDay: 2 } } });
    for (let i = 0; i < 2; i++) expect((await app.inject({ method: 'POST', url: '/hazard-reports', headers: auth(), payload: report })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: '/hazard-reports', headers: auth(), payload: report })).statusCode).toBe(429);
  });

  it('review → new dataset version with provenance → live validation changes → reporter acknowledged', async () => {
    const safety = loadConfig('test', {}, {}).safety;
    const { app, ctx } = testApp({ providers: { routing: engineWith(direct) } });
    const p = await createProfile(app, { height_m: 3.6 }); // fits under a 3.9 m bridge… if the bridge really were 3.9 m
    const filed = HazardReportSchema.parse((await app.inject({ method: 'POST', url: '/hazard-reports', headers: auth(), payload: { ...report, kind: 'MISSING_RESTRICTION', observed_clearance_m: 3.6 } })).json());

    // In the queue — and NOT affecting validation.
    expect((await app.inject({ url: '/review/hazard-reports' })).json().reports.map((r: { id: string }) => r.id)).toEqual([filed.id]);
    const before = await app.inject({ method: 'POST', url: '/safety/validate', headers: auth(), payload: { geometry: direct, truck_profile_id: p.id } });
    expect(before.json().safety_result.status).toBe('PASS');

    // A reviewer verifies it and supplies the record to add.
    const decision = {
      decision: 'ACCEPT',
      reviewer: 'safety-team',
      reason: 'Posted sign confirmed from site photo',
      record: { type: 'LOW_CLEARANCE', location: onDirect, value: 3.6, description: 'Unlisted low underpass', confidence: 'MEDIUM', evidence: 'site photo 2026-11-29, sign 11′10″' },
    };
    const reviewed = (await app.inject({ method: 'POST', url: `/review/hazard-reports/${filed.id}`, payload: decision })).json();
    expect(reviewed).toMatchObject({ status: 'ACCEPTED', acknowledgement: expect.stringMatching(/verified/) });
    // Still not live: only a dataset release changes validation.
    expect((await app.inject({ method: 'POST', url: '/safety/validate', headers: auth(), payload: { geometry: direct, truck_profile_id: p.id } })).json().safety_result.status).toBe('PASS');
    // Deciding twice is a conflict.
    expect((await app.inject({ method: 'POST', url: `/review/hazard-reports/${filed.id}`, payload: decision })).statusCode).toBe(409);

    // The pipeline builds the next dataset version from the export.
    const exported = (await app.inject({ url: '/review/hazard-reports/export' })).json();
    const adapter = reviewedRecords(JSON.stringify(exported), { raw: { url: 'https://drayvision.invalid/review/hazard-reports/export', retrieved_at: exported.exported_at, sha256: 'a'.repeat(64) } });
    const { dataset } = buildDataset({ region: 'test', bbox: [-75, 40, -73, 41], date: '2026-12-01', sources: [adapter] });
    const rec = dataset.records[0]!;
    expect(rec.provenance).toMatchObject({ source_kind: 'REVIEWED_DRIVER_REPORT', source_record_id: filed.id, source_date: expect.any(String) });
    expect(rec.confidence).toBe('MEDIUM');

    // The API restarts on the new version: the report ships and the driver is thanked.
    const next = testApp({ providers: { routing: engineWith(direct) } });
    next.ctx.hazardReports = ctx.hazardReports;
    next.ctx.profiles = ctx.profiles;
    next.ctx.data.restrictions = new RestrictionDatasets(activate(dataset, safety));
    await next.app.ready();
    const mine = HazardReportListSchema.parse((await next.app.inject({ url: '/hazard-reports/mine', headers: auth() })).json()).reports;
    expect(mine[0]).toMatchObject({ status: 'SHIPPED', shipped: { dataset_version: dataset.version, record_ids: [rec.id] } });
    expect(mine[0]!.acknowledgement).toMatch(/your report was verified and is now part of DrayVision's safety checks/);
    const after = await next.app.inject({ method: 'POST', url: '/safety/validate', headers: auth(), payload: { geometry: direct, truck_profile_id: p.id } });
    expect(after.json().safety_result).toMatchObject({ status: 'REJECT', violations: [expect.objectContaining({ hazard_id: rec.id })] });
  });

  it('a rejected report tells the reporter why', async () => {
    const { app } = testApp();
    const filed = (await app.inject({ method: 'POST', url: '/hazard-reports', headers: auth(), payload: report })).json();
    await app.inject({ method: 'POST', url: `/review/hazard-reports/${filed.id}`, payload: { decision: 'REJECT', reviewer: 'safety-team', reason: 'Sign reads 13′11″; our record is correct' } });
    const mine = (await app.inject({ url: '/hazard-reports/mine', headers: auth() })).json().reports;
    expect(mine[0]).toMatchObject({ status: 'REJECTED', acknowledgement: expect.stringMatching(/Sign reads 13′11″/) });
  });
});
