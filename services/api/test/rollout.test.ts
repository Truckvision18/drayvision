import { readFileSync } from 'node:fs';
import {
  CamerasResponseSchema,
  HealthResponseSchema,
  PullbackSchema,
  RouteResponseSchema,
  RouteSchema,
  TrafficCorridorResponseSchema,
  type CoverageEntry,
  type Pullback,
} from '@drayvision/shared';
import { describe, expect, it } from 'vitest';
import { loadConfig, type AppConfig, type DeepPartial } from '../config/index.js';
import { fromRoot } from '../src/paths.js';
import { CameraRegistry, CameraRegistryFileSchema, decideCamera } from '../src/rights/cameras.js';
import { lineFrom, lineToLineM, lineTouchesRing, pointInRing, samplesAlong, segmentDistanceM } from '../src/rollout/geometry.js';
import { rolloutRefs } from '../src/rollout/refs.js';
import { GUIDANCE_MESSAGES, readRolloutFiles, RolloutService, type RolloutFiles } from '../src/rollout/service.js';
import { auth, createProfile, DEPARTURE, destination, origin, testApp } from './helpers.js';

/**
 * Phase 14: turn-by-turn only where it has been verified, pull-backs that win over everything,
 * cameras limited to audited feeds, advertiser inventory only after the pilot is stable.
 *
 * The mock router drives a straight line from (-74.0, 40.70) to (-74.0, 40.71) — about 1.1 km north.
 */
const ROUTE_LINE: Array<[number, number]> = [
  [origin.lng, origin.lat],
  [destination.lng, destination.lat],
];

const corridor = (over: Partial<Extract<CoverageEntry, { kind: 'CORRIDOR' }>> = {}): CoverageEntry => ({
  kind: 'CORRIDOR',
  id: 'doremus-ave',
  name: 'Doremus Ave, Port Newark (fixture)',
  line: [
    [-74.0, 40.699],
    [-74.0, 40.711],
  ],
  buffer_m: 60,
  golden_case_ids: ['no-recorded-structure'],
  reviewed_by: 'route-safety reviewer (fixture)',
  reviewed_at: '2026-12-01',
  evidence_ref: 'docs/gate/route-review.json#doremus-ave',
  ...over,
});

const region = (over: Partial<Extract<CoverageEntry, { kind: 'REGION' }>> = {}): CoverageEntry => ({
  kind: 'REGION',
  id: 'nynj-pilot',
  name: 'NY/NJ pilot region (fixture box)',
  ring: [
    [-74.3, 40.5],
    [-73.7, 40.5],
    [-73.7, 40.95],
    [-74.3, 40.95],
    [-74.3, 40.5],
  ],
  dot_feed_ids: ['mock'],
  restriction_source_ids: ['fixture-source'],
  golden_case_ids: ['no-recorded-structure'],
  reviewed_by: 'route-safety reviewer (fixture)',
  reviewed_at: '2026-12-01',
  evidence_ref: 'docs/gate/route-review.json#nynj',
  ...over,
});

const active = (scope: Pullback['scope'], id = 'pb-1'): Pullback => ({
  id,
  status: 'ACTIVE',
  scope,
  what_happened: 'A 13′6″ rig was guided under a 12′10″ bridge the dataset did not have (fixture).',
  incident_ref: 'INC-0001',
  since: '2026-12-05T10:00:00.000Z',
  recorded_by: 'safety on-call (fixture)',
});

const files = (over: { entries?: CoverageEntry[]; pullbacks?: Pullback[]; audits?: RolloutFiles['cameraAudit']['audits'] } = {}): RolloutFiles => ({
  coverage: { version: 'test-coverage', entries: over.entries ?? [] },
  pullbacks: { version: 'test-pullbacks', pullbacks: over.pullbacks ?? [] },
  cameraAudit: { version: 'test-audit', audits: over.audits ?? [] },
});

const beta: DeepPartial<AppConfig> = { rollout: { stage: 'CLOSED_BETA', requireCoverage: true } };
const pilotStage: DeepPartial<AppConfig> = { rollout: { stage: 'PILOT', requireCoverage: true } };

/** The refs a rollout service checks against: the real golden corpus, a fixture source, the mock feed. */
const refs = { goldenCaseIds: new Set(['no-recorded-structure']), restrictionSourceIds: new Set(['fixture-source']), feedIds: new Set(['mock']) };
const service = (f: RolloutFiles, config: DeepPartial<AppConfig> = beta, now: () => Date = () => new Date('2026-12-10T12:00:00Z')) =>
  new RolloutService({ config: loadConfig('test', config, {}), refs, now, read: () => f });

const RIG = { hazmat: { carrying: false } };
const HAZMAT_RIG = { hazmat: { carrying: true } };

async function plan(app: ReturnType<typeof testApp>['app'], profileOver: Parameters<typeof createProfile>[1] = {}) {
  const p = await createProfile(app, profileOver);
  const res = await app.inject({ method: 'POST', url: '/route', headers: auth(), payload: { origin, destination_coords: destination, departure_time: DEPARTURE, truck_profile_id: p.id } });
  expect(res.statusCode).toBe(200);
  return RouteResponseSchema.parse(res.json());
}

describe('rollout config: pilot / prod never skip the rules', () => {
  it('pilot and prod start in the closed beta with coverage and camera audits required; dev / test run everything', () => {
    for (const env of ['pilot', 'prod'] as const) {
      const c = loadConfig(env, { budgets: { monthlyUsd: { total: 100 } } }, {});
      expect(c.rollout).toMatchObject({ stage: 'CLOSED_BETA', requireCoverage: true, requireCameraAudit: true });
    }
    expect(loadConfig('dev', {}, {}).rollout).toMatchObject({ stage: 'NATIONAL', requireCoverage: false });
    expect(loadConfig('test', {}, {}).rollout).toMatchObject({ stage: 'NATIONAL', requireCoverage: false });
  });

  it('refuses a stage past the closed beta without every approval up to it, and refuses switching the checks off', () => {
    const approval = { approvedAt: '2027-02-01', approvedBy: 'ops lead', evidenceRef: 'docs/gate/reports/2027-02-01.json' };
    expect(() => loadConfig('pilot', { rollout: { stage: 'PILOT' } }, {})).toThrow(/rollout.stageApprovals.PILOT/);
    expect(loadConfig('pilot', { rollout: { stage: 'PILOT', stageApprovals: { PILOT: approval } } }, {}).rollout.stage).toBe('PILOT');
    expect(() => loadConfig('pilot', { rollout: { stage: 'FEATURE_EXPANSION', stageApprovals: { PILOT: approval } } }, {})).toThrow(/stageApprovals.FEATURE_EXPANSION/);
    expect(() => loadConfig('pilot', { rollout: { stage: 'FEATURE_EXPANSION', stageApprovals: { FEATURE_EXPANSION: approval } } }, {})).toThrow(/stageApprovals.PILOT/);
    expect(() => loadConfig('pilot', { rollout: { requireCoverage: false } }, {})).toThrow(/requireCoverage/);
    expect(() => loadConfig('pilot', { rollout: { requireCameraAudit: false } }, {})).toThrow(/requireCameraAudit/);
  });

  it('the shipped data/rollout files are valid against the served data, and empty (nothing is cleared until it is verified)', () => {
    const c = loadConfig('pilot', {}, {});
    const f = readRolloutFiles(c.rollout);
    expect(f.coverage.entries).toEqual([]);
    expect(f.pullbacks.pullbacks).toEqual([]);
    expect(f.cameraAudit.audits).toEqual([]);
    const corpus = JSON.parse(readFileSync(fromRoot('data/test-routes/corpus.json'), 'utf8')) as { cases: Array<{ id: string }> };
    expect([...rolloutRefs(c, { restrictions: { current: { sources: [] } } as never }).goldenCaseIds]).toEqual(corpus.cases.map((x) => x.id));
  });
});

describe('guidance: turn-by-turn only inside verified coverage', () => {
  it('closed beta with nothing covered: every route is planning-only, said plainly', () => {
    expect(service(files()).guidanceFor(ROUTE_LINE, RIG)).toEqual({
      mode: 'PLANNING_ONLY',
      reason: 'OUTSIDE_COVERAGE',
      message: GUIDANCE_MESSAGES.OUTSIDE_COVERAGE_BETA,
      ref: null,
    });
  });

  it('a covered corridor clears a route that stays inside it, and only that route', () => {
    const s = service(files({ entries: [corridor()] }));
    expect(s.guidanceFor(ROUTE_LINE, RIG)).toEqual({ mode: 'TURN_BY_TURN' });
    // Runs 1.1 km past the end of the corridor.
    expect(s.guidanceFor([...ROUTE_LINE, [-74.0, 40.72]], RIG)).toMatchObject({ mode: 'PLANNING_ONLY', reason: 'OUTSIDE_COVERAGE' });
    // Leaves the corridor sideways in the middle (both end points inside): caught by sampling.
    expect(
      s.guidanceFor(
        [
          [-74.0, 40.7],
          [-74.004, 40.705],
          [-74.0, 40.71],
        ],
        RIG,
      ),
    ).toMatchObject({ mode: 'PLANNING_ONLY', reason: 'OUTSIDE_COVERAGE' });
  });

  it('a launched region counts only from the pilot stage on: in the closed beta, corridors only', () => {
    const f = files({ entries: [region()] });
    expect(service(f, beta).guidanceFor(ROUTE_LINE, RIG)).toMatchObject({ mode: 'PLANNING_ONLY', reason: 'OUTSIDE_COVERAGE' });
    expect(service(f, pilotStage).guidanceFor(ROUTE_LINE, RIG)).toEqual({ mode: 'TURN_BY_TURN' });
    // Out of the region (Boston): planning-only, with the post-beta wording.
    expect(
      service(f, pilotStage).guidanceFor(
        [
          [-71.06, 42.36],
          [-71.05, 42.37],
        ],
        RIG,
      ),
    ).toEqual({ mode: 'PLANNING_ONLY', reason: 'OUTSIDE_COVERAGE', message: GUIDANCE_MESSAGES.OUTSIDE_COVERAGE, ref: null });
  });

  it('a state does not launch because the map covers it: a region needs its DOT feed, restriction source and golden cases', () => {
    expect(() => service(files({ entries: [region({ dot_feed_ids: ['ct511'] })] }), pilotStage)).toThrow(/DOT feed "ct511" is not an enabled traffic feed/);
    expect(() => service(files({ entries: [region({ restriction_source_ids: ['ctdot-bridges'] })] }), pilotStage)).toThrow(/restriction source "ctdot-bridges"/);
    expect(() => service(files({ entries: [corridor({ golden_case_ids: ['not-a-case'] })] }))).toThrow(/golden case "not-a-case" is not in the golden corpus/);
    expect(() => service(files({ entries: [corridor(), corridor()] }))).toThrow(/duplicate id "doremus-ave"/);
  });

  it('dev / test (coverage not required): turn-by-turn on any route — but pull-backs still apply', () => {
    const dev: DeepPartial<AppConfig> = {};
    expect(service(files(), dev).guidanceFor(ROUTE_LINE, RIG)).toEqual({ mode: 'TURN_BY_TURN' });
    expect(service(files({ pullbacks: [active({ kind: 'ALL' })] }), dev).guidanceFor(ROUTE_LINE, RIG)).toMatchObject({ mode: 'PLANNING_ONLY', reason: 'SAFETY_PULLBACK', ref: 'pb-1' });
  });
});

describe('pull-back rule: a critical miss sends it back to planning-only until fixed and re-passed', () => {
  const covered = [corridor()];

  it('a pull-back wins over coverage; exact geometry catches a crossing between route vertices', () => {
    // A cross street at 40.705 (half-way between the route's only two vertices), 5 m buffer.
    const crossing = active({ kind: 'CORRIDOR', line: [[-74.01, 40.705], [-73.99, 40.705]], buffer_m: 5 });
    const s = service(files({ entries: covered, pullbacks: [crossing] }));
    expect(s.guidanceFor(ROUTE_LINE, RIG)).toEqual({ mode: 'PLANNING_ONLY', reason: 'SAFETY_PULLBACK', message: GUIDANCE_MESSAGES.SAFETY_PULLBACK, ref: 'pb-1' });
    // A parallel street 200 m away is not touched.
    const parallel = active({ kind: 'CORRIDOR', line: [[-73.9976, 40.69], [-73.9976, 40.72]], buffer_m: 20 });
    expect(service(files({ entries: covered, pullbacks: [parallel] })).guidanceFor(ROUTE_LINE, RIG)).toEqual({ mode: 'TURN_BY_TURN' });
  });

  it('covers a corridor, an area, a coverage entry (a state), everything, or a feature (hazmat)', () => {
    const area = active({ kind: 'AREA', ring: [[-74.001, 40.704], [-73.999, 40.704], [-73.999, 40.706], [-74.001, 40.706], [-74.001, 40.704]] });
    expect(service(files({ entries: covered, pullbacks: [area] })).guidanceFor(ROUTE_LINE, RIG)).toMatchObject({ reason: 'SAFETY_PULLBACK' });
    const state = active({ kind: 'COVERAGE', coverage_id: 'doremus-ave' });
    expect(service(files({ entries: covered, pullbacks: [state] })).guidanceFor(ROUTE_LINE, RIG)).toMatchObject({ reason: 'SAFETY_PULLBACK' });
    const all = active({ kind: 'ALL' });
    expect(service(files({ entries: covered, pullbacks: [all] })).guidanceFor(ROUTE_LINE, RIG)).toMatchObject({ reason: 'SAFETY_PULLBACK' });
    const hazmat = service(files({ entries: covered, pullbacks: [active({ kind: 'HAZMAT' })] }));
    expect(hazmat.guidanceFor(ROUTE_LINE, RIG)).toEqual({ mode: 'TURN_BY_TURN' });
    expect(hazmat.guidanceFor(ROUTE_LINE, HAZMAT_RIG)).toMatchObject({ reason: 'SAFETY_PULLBACK' });
  });

  it('a pull-back naming a coverage entry that does not exist is an error, never a silent no-op', () => {
    expect(() => service(files({ entries: covered, pullbacks: [active({ kind: 'COVERAGE', coverage_id: 'doremus-av' })] }))).toThrow(/coverage "doremus-av" does not exist/);
  });

  it('lifted only with the explanation, the fix and the re-passed gate items', () => {
    const lifted = {
      ...active({ kind: 'ALL' }),
      status: 'LIFTED',
      lifted_at: '2026-12-08T10:00:00.000Z',
      explanation: 'The bridge was missing from NBI; added from the NJDOT clearance list.',
      fix_ref: 'restrictions 2026-12-08.abc; golden case nj-new-bridge',
      gate_items_repassed: [2, 3],
      gate_report_ref: 'docs/gate/reports/2026-12-08.json',
    };
    expect(service(files({ entries: covered, pullbacks: [lifted as Pullback] })).guidanceFor(ROUTE_LINE, RIG)).toEqual({ mode: 'TURN_BY_TURN' });
    const { gate_items_repassed: _omit, ...withoutRepass } = lifted;
    expect(PullbackSchema.safeParse(lifted).success).toBe(true);
    expect(PullbackSchema.safeParse(withoutRepass).success).toBe(false);
    expect(PullbackSchema.safeParse({ ...lifted, explanation: '' }).success).toBe(false);
    expect(PullbackSchema.safeParse({ ...lifted, gate_items_repassed: [] }).success).toBe(false);
  });

  it('takes effect without a restart (re-read every reloadSeconds); an unreadable file pauses turn-by-turn everywhere and alerts', () => {
    let t = Date.parse('2026-12-10T12:00:00Z');
    let current = files({ entries: covered });
    const problems: string[] = [];
    const s = new RolloutService({
      config: loadConfig('test', beta, {}),
      refs,
      now: () => new Date(t),
      read: () => current,
      onProblem: (p) => problems.push(p),
    });
    expect(s.guidanceFor(ROUTE_LINE, RIG)).toEqual({ mode: 'TURN_BY_TURN' });
    current = files({ entries: covered, pullbacks: [active({ kind: 'ALL' })] });
    t += 29_000;
    expect(s.guidanceFor(ROUTE_LINE, RIG)).toEqual({ mode: 'TURN_BY_TURN' }); // not yet re-read
    t += 1_000;
    expect(s.guidanceFor(ROUTE_LINE, RIG)).toMatchObject({ reason: 'SAFETY_PULLBACK' });
    current = files({ entries: covered, pullbacks: [active({ kind: 'COVERAGE', coverage_id: 'typo' })] });
    t += 30_000;
    expect(s.guidanceFor(ROUTE_LINE, RIG)).toEqual({ mode: 'PLANNING_ONLY', reason: 'ROLLOUT_DATA_INVALID', message: GUIDANCE_MESSAGES.ROLLOUT_DATA_INVALID, ref: null });
    expect(problems).toEqual([expect.stringMatching(/coverage "typo" does not exist/)]);
    expect(s.status(false)).toMatchObject({ data: expect.stringMatching(/typo/), active_pullbacks: [] });
  });
});

describe('POST /route carries the decision on every route; /health reports the rollout', () => {
  it('test env: turn-by-turn (every feature on)', async () => {
    const { app } = testApp();
    expect((await plan(app)).routes[0]!.guidance).toEqual({ mode: 'TURN_BY_TURN' });
  });

  it('a simulated pilot in the closed beta with the shipped (empty) coverage: planning-only, and /health says why', async () => {
    const { app } = testApp({ config: { environment: 'pilot' } as never });
    const body = await plan(app);
    expect(body.routes[0]!.guidance).toMatchObject({ mode: 'PLANNING_ONLY', reason: 'OUTSIDE_COVERAGE' });
    const health = HealthResponseSchema.parse((await app.inject({ url: '/health' })).json());
    expect(health.rollout).toMatchObject({ stage: 'CLOSED_BETA', coverage_required: true, data: 'ok', corridors: 0, regions: 0, active_pullbacks: [], advertiser_inventory: false });
  });

  it('coverage and pull-backs decide per request — a cached route never carries yesterday’s decision', async () => {
    let current = files({ entries: [corridor()] });
    const { app, ctx } = testApp({ config: beta, rollout: () => current });
    expect((await plan(app)).routes[0]!.guidance).toEqual({ mode: 'TURN_BY_TURN' });
    current = files({ entries: [corridor()], pullbacks: [active({ kind: 'COVERAGE', coverage_id: 'doremus-ave' })] });
    ctx.rollout.reload();
    expect((await plan(app)).routes[0]!.guidance).toMatchObject({ mode: 'PLANNING_ONLY', reason: 'SAFETY_PULLBACK', ref: 'pb-1' });
  });

  it('a route without a decision (an old cache, an old server) is planning-only: absence never means go', () => {
    expect(RouteSchema.shape.guidance.parse(undefined)).toMatchObject({ mode: 'PLANNING_ONLY', reason: 'NOT_CLEARED' });
  });
});

describe('a pull-back reaches a trip already under way (POST /traffic/corridor, polled while navigating)', () => {
  const poll = async (app: ReturnType<typeof testApp>['app'], body: Record<string, unknown>) => {
    const res = await app.inject({ method: 'POST', url: '/traffic/corridor', payload: { geometry: ROUTE_LINE, ...body } });
    expect(res.statusCode).toBe(200);
    return TrafficCorridorResponseSchema.parse(res.json());
  };
  // Across the far end of the route, about 1 km along it.
  const farEnd = active({
    kind: 'CORRIDOR',
    line: [
      [-74.002, 40.709],
      [-73.998, 40.709],
    ],
    buffer_m: 20,
  });

  it('every poll carries the decision for what is still ahead', async () => {
    let current = files({ entries: [corridor()] });
    const { app, ctx } = testApp({ config: beta, rollout: () => current });
    expect((await poll(app, { from_along_m: 0, hazmat_carrying: false })).guidance).toEqual({ mode: 'TURN_BY_TURN' });
    current = files({ entries: [corridor()], pullbacks: [farEnd] });
    ctx.rollout.reload();
    expect((await poll(app, { from_along_m: 200, hazmat_carrying: false })).guidance).toMatchObject({ mode: 'PLANNING_ONLY', reason: 'SAFETY_PULLBACK', ref: 'pb-1' });
    // Already past it: what is behind the driver no longer matters.
    expect((await poll(app, { from_along_m: 1050, hazmat_carrying: false })).guidance).toEqual({ mode: 'TURN_BY_TURN' });
  });

  it('a hazmat pull-back reaches hazmat trips — and any trip that does not say (fail closed)', async () => {
    const { app } = testApp({ config: beta, rollout: () => files({ entries: [corridor()], pullbacks: [active({ kind: 'HAZMAT' })] }) });
    expect((await poll(app, { hazmat_carrying: false })).guidance).toEqual({ mode: 'TURN_BY_TURN' });
    expect((await poll(app, { hazmat_carrying: true })).guidance).toMatchObject({ mode: 'PLANNING_ONLY', reason: 'SAFETY_PULLBACK' });
    expect((await poll(app, {})).guidance).toMatchObject({ mode: 'PLANNING_ONLY', reason: 'SAFETY_PULLBACK' });
  });

  it('unreadable rollout data withdraws guidance from trips under way too', async () => {
    let broken = false;
    const { app, ctx } = testApp({
      config: beta,
      rollout: () => {
        if (broken) throw new Error('coverage.json: Unexpected token');
        return files({ entries: [corridor()] });
      },
    });
    expect((await poll(app, { hazmat_carrying: false })).guidance).toEqual({ mode: 'TURN_BY_TURN' });
    broken = true;
    ctx.rollout.reload();
    expect((await poll(app, { hazmat_carrying: false })).guidance).toMatchObject({ mode: 'PLANNING_ONLY', reason: 'ROLLOUT_DATA_INVALID' });
  });
});

describe('cameras: only audited authorized feeds are embedded', () => {
  const world = '-180,-90,180,90';
  const audit = { camera_id: 'fixture-dot:cam-http', source: 'fixture-dot', authorized_by: 'Fixture DOT camera program office', terms_url: 'https://cams.fixture.test/terms', agreement_ref: 'FX-2026-01', audited_by: 'rights reviewer (fixture)', audited_at: '2026-12-01', evidence_ref: 'docs/gate/camera-audit.json' };
  const listed = async (app: ReturnType<typeof testApp>['app']) => CamerasResponseSchema.parse((await app.inject({ url: `/cameras?bbox=${world}` })).json()).cameras;

  it('without an audit, an AUTHORIZED_EMBED camera is never embedded (no official page → not shown at all)', async () => {
    const { app } = testApp({ config: { rollout: { requireCameraAudit: true } } });
    const cams = await listed(app);
    expect(cams.filter((c) => c.display === 'EMBED')).toEqual([]);
    expect(cams.map((c) => c.id)).not.toContain('fixture-dot:cam-http');
    expect((await app.inject({ url: '/cameras/fixture-dot:cam-http/still' })).statusCode).not.toBe(200);
  });

  it('an audit matching the current rights evidence allows the embed; any change to the evidence voids it', async () => {
    const ok = testApp({ config: { rollout: { requireCameraAudit: true } }, rollout: () => files({ audits: [audit] }) });
    expect((await listed(ok.app)).filter((c) => c.display === 'EMBED').map((c) => c.id)).toEqual(['fixture-dot:cam-http']);
    const stale = testApp({ config: { rollout: { requireCameraAudit: true } }, rollout: () => files({ audits: [{ ...audit, agreement_ref: 'FX-2025-07' }] }) });
    expect((await listed(stale.app)).filter((c) => c.display === 'EMBED')).toEqual([]);
  });

  it('an unaudited embed camera that has an official page is served link-only', () => {
    const raw = JSON.parse(readFileSync(fromRoot('services/api/test/fixtures/cameras/registry.json'), 'utf8'));
    for (const c of raw.cameras) if (c.camera_id === 'fixture-dot:cam-http') c.official_page_url = 'https://cams.fixture.test/cam-http';
    const registry = new CameraRegistry([{ path: 'fixture', data: CameraRegistryFileSchema.parse(raw) }], { environment: 'test', minRefreshIntervalSeconds: 1 });
    expect(decideCamera(registry, 'fixture-dot:cam-http', { disabledSources: [], embedAudited: () => false }).kind).toBe('LINK_ONLY');
    expect(decideCamera(registry, 'fixture-dot:cam-http', { disabledSources: [], embedAudited: () => true }).kind).toBe('EMBED');
    expect(decideCamera(registry, 'fixture-dot:cam-http', { disabledSources: [] }).kind).toBe('EMBED');
  });
});

describe('advertiser inventory opens only at FEATURE_EXPANSION', () => {
  it.each([
    ['CLOSED_BETA', false],
    ['PILOT', false],
    ['FEATURE_EXPANSION', true],
    ['NATIONAL', true],
  ] as const)('%s → sponsored content %s', (stage, open) => {
    const { ctx } = testApp({ config: { rollout: { stage } } });
    expect(ctx.sponsored.enabled()).toBe(open);
    if (!open) expect(ctx.sponsored.rights().reason).toMatch(/FEATURE_EXPANSION/);
  });
});

describe('rollout geometry', () => {
  it('segment distance is exact, including crossings', () => {
    expect(segmentDistanceM([-74, 40.7], [-74, 40.71], [-74.01, 40.705], [-73.99, 40.705])).toBe(0);
    expect(segmentDistanceM([-74, 40.7], [-74, 40.71], [-73.99, 40.7], [-73.99, 40.71])).toBeCloseTo(843, -1);
    expect(lineToLineM(ROUTE_LINE, [[-73.9976, 40.69], [-73.9976, 40.72]])).toBeCloseTo(202, -1);
  });

  it('samples no further apart than asked, keeping every vertex', () => {
    const pts = samplesAlong(ROUTE_LINE, 50);
    expect(pts[0]).toEqual(ROUTE_LINE[0]);
    expect(pts.at(-1)).toEqual(ROUTE_LINE[1]);
    for (let i = 1; i < pts.length; i++) expect(segmentDistanceM(pts[i - 1]!, pts[i - 1]!, pts[i]!, pts[i]!)).toBeLessThanOrEqual(50);
  });

  it('lineFrom: the rest of a route from a distance along it', () => {
    expect(lineFrom(ROUTE_LINE, 0)).toEqual(ROUTE_LINE);
    const half = lineFrom(ROUTE_LINE, 556);
    expect(half).toHaveLength(2);
    expect(half[0]![1]).toBeCloseTo(40.705, 3);
    expect(half[1]).toEqual(ROUTE_LINE[1]);
    expect(lineFrom(ROUTE_LINE, 5000)).toEqual([ROUTE_LINE[1], ROUTE_LINE[1]]);
    const bent: Array<[number, number]> = [
      [-74, 40.7],
      [-74, 40.705],
      [-73.99, 40.705],
    ];
    const rest = lineFrom(bent, 600); // past the bend (≈556 m)
    expect(rest).toHaveLength(2);
    expect(rest[0]![1]).toBeCloseTo(40.705, 6);
    expect(rest[0]![0]).toBeGreaterThan(-74);
    expect(rest[1]).toEqual(bent[2]);
  });

  it('rings: inside, outside, on the edge, and a line that only crosses through', () => {
    const ring: Array<[number, number]> = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
    expect(pointInRing([0.5, 0.5], ring)).toBe(true);
    expect(pointInRing([1.5, 0.5], ring)).toBe(false);
    expect(pointInRing([1, 0.5], ring)).toBe(true);
    expect(lineTouchesRing([[-1, 0.5], [2, 0.5]], ring)).toBe(true);
    expect(lineTouchesRing([[-1, 2], [2, 2]], ring)).toBe(false);
  });
});
