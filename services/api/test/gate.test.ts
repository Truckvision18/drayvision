import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Facility, TerminalRecord } from '@drayvision/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { fromRoot } from '../src/paths.js';
import { DEVICE_STEPS, EVIDENCE_FILES, evaluateGate, formatGate, loadGateWorld, readEvidence, type GateReport, type GateWorld } from '../src/rollout/gate.js';
import { facility } from './helpers.js';

/**
 * Phase 14: the go-live gate. It never passes on missing evidence, every threshold in the
 * checklist is enforced, and what the repository can check itself is checked, not asserted.
 */
const NOW = new Date('2027-03-01T12:00:00Z');
const real = loadGateWorld(NOW);
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const evidenceDir = (files: Record<string, unknown>): string => {
  const dir = mkdtempSync(join(tmpdir(), 'dv-gate-'));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
  return dir;
};
const statusOf = (r: GateReport, n: number) => r.items.find((i) => i.n === n)!.status;
const textOf = (r: GateReport, n: number) =>
  r.items
    .find((i) => i.n === n)!
    .checks.map((c) => `${c.status}: ${c.text}`)
    .join('\n');

describe('the gate on this repository, as it stands', () => {
  const report = evaluateGate(real, readEvidence(evidenceDir({})));

  it('does not pass: no evidence exists yet, and nothing is filled in to make it pass', () => {
    expect(report.passed).toBe(false);
    expect(report.items.map((i) => i.n)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    for (const n of [1, 3, 4, 8]) expect(statusOf(report, n)).toBe('NEEDS_EVIDENCE');
    expect(formatGate(report)).toMatch(/RESULT: NOT READY — \d+ of 12 pass/);
  });

  it('checks what the repository can check itself', () => {
    expect(textOf(report, 2)).toMatch(/PASS: golden geometry cases (\d+)\/\1 pass against restrictions .+ incl\. \d+ must-reject/);
    expect(textOf(report, 6)).toMatch(/FAIL: data\/facilities .* has 0 facilities with verified entrances/);
    expect(textOf(report, 7)).toMatch(/FAIL: the terminal directory .* is empty/);
    expect(textOf(report, 9)).toMatch(/NEEDS_EVIDENCE: metrics\.freeModelAssessment is null/);
    expect(textOf(report, 11)).toMatch(/PASS: iOS location purpose string present/);
    expect(statusOf(report, 10)).toBe('PASS'); // advertiser inventory stays closed in the closed beta
  });

  it('the shipped docs/gate holds no evidence; the examples are never read as evidence and never validate as-is', () => {
    const shipped = readdirSync(fromRoot('docs/gate')).filter((f) => f.endsWith('.json'));
    expect(shipped).toEqual([]);
    const examples = readEvidence(fromRoot('docs/gate/examples'));
    for (const e of Object.values(examples)) expect(e.state).toBe('invalid'); // each carries "_example"
  });

  it('the device check has a step for every surface the app locks while moving', () => {
    const src = readFileSync(fromRoot('apps/mobile/src/safety/parkedGate.tsx'), 'utf8');
    const list = /export const PARKED_SURFACES[^=]*=\s*\[([^\]]*)\]/.exec(src)?.[1];
    expect(list, 'PARKED_SURFACES not found in parkedGate.tsx').toBeTruthy();
    const surfaces = [...list!.matchAll(/'([a-z-]+)'/g)].map((m) => m[1]!);
    expect(surfaces.length).toBeGreaterThanOrEqual(6);
    for (const s of surfaces) expect(DEVICE_STEPS, `no device step for the parked-only surface "${s}"`).toContain(`moving-${s}-locked`);
  });

  it('every example shows the real format (it validates once its "_example" key is removed)', () => {
    for (const [file, schema] of Object.values(EVIDENCE_FILES)) {
      const { _example, ...body } = JSON.parse(readFileSync(fromRoot(`docs/gate/examples/${file}`), 'utf8')) as Record<string, unknown>;
      expect(_example).toMatch(/^EXAMPLE ONLY/);
      const parsed = schema.safeParse(body);
      expect(parsed.success, `${file}: ${parsed.success ? '' : JSON.stringify(parsed.error.issues)}`).toBe(true);
    }
  });
});

// ---- a world and evidence set where every item is met --------------------------------------
const facilities: Facility[] = Array.from({ length: 30 }, (_, i) => ({
  ...facility,
  id: `fac-${i}`,
  truck_entrances: [{ ...facility.truck_entrances[0]!, id: `fac-${i}-gate` }],
}));
const world: GateWorld = {
  ...real,
  pilot: { ...real.pilot, metrics: { ...real.pilot.metrics, freeModelAssessment: { assessedAt: '2027-02-20', summary: 'Covered by pilot sponsors at this volume.', evidenceRef: 'docs/GO_LIVE.md#free-model' } } },
  facilities: { version: 'fx-facilities', records: facilities },
  terminals: { version: 'fx-terminals', records: [{ facility_id: 'fac-0' } as TerminalRecord] },
  rollout: {
    files: {
      coverage: {
        version: 'fx-coverage',
        entries: [
          {
            kind: 'CORRIDOR',
            id: 'doremus',
            name: 'Doremus Ave',
            line: [
              [-74.0, 40.7],
              [-74.0, 40.71],
            ],
            buffer_m: 60,
            golden_case_ids: ['no-recorded-structure'],
            reviewed_by: 'r',
            reviewed_at: '2027-01-20',
            evidence_ref: 'docs/gate/route-review.json',
          },
        ],
      },
      pullbacks: { version: 'fx-pb', pullbacks: [] },
      cameraAudit: { version: 'fx-audit', audits: [] },
    },
    problems: [],
  },
  refExists: () => true,
};

const odPairs = world.corpus.cases.flatMap((k) => (k.kind === 'od' ? k.expect.map((e) => ({ case_id: k.id, profile: e.profile, passed: true })) : []));
const steps = Object.fromEntries(DEVICE_STEPS.map((s) => [s, 'PASS']));
const device = (platform: 'ios' | 'android') => ({ platform, device_model: platform === 'ios' ? 'iPhone 15' : 'Pixel 8', os_version: 'x', app_build: 'abc1234', tested_by: 't', tested_at: '2027-02-01', real_device_in_vehicle: true, steps, notes: '' });

const complete = (): Record<string, Record<string, unknown>> => ({
  'routing-run.json': { ran_at: '2027-01-15T14:00:00Z', ran_by: 'ops', command: 'make routing-nynj', corpus_version: world.corpus.corpus_version, restrictions_version: world.restrictions.version, routing_graph: '2027-01-01', routing_engine: 'valhalla 3.9.1', od_cases: odPairs, log_ref: 'docs/gate/logs/run.txt' },
  'provider-comparison.json': {
    provider: 'a commercial truck router',
    provider_api: 'its truck routing API',
    compared_at: '2027-01-16',
    compared_by: 'eng',
    corpus_version: world.corpus.corpus_version,
    cases: world.corpus.cases.map((c) => ({ case_id: c.id, profile: 'tall-40ft-container-rig', drayvision: 'x', provider_result: 'y', agrees: true, note: '' })),
    writeup_ref: 'docs/gate/provider-comparison.md',
  },
  'known-gaps.json': { restrictions_version: world.restrictions.version, reviewed_by: 'safety', reviewed_at: '2027-01-16', gaps: world.restrictions.knownGaps.map((gap) => ({ gap, disposition: 'ACCEPTED_WITH_NOTICE', explanation: 'shown to drivers' })) },
  'route-review.json': {
    reviewer: 'independent reviewer',
    independent: true,
    reviewed_at: '2027-01-20',
    restrictions_version: world.restrictions.version,
    routes: Array.from({ length: 50 }, (_, i) => ({ validation_id: `v-${i}`, profile: i % 2 ? 'tall-40ft-container-rig' : 'standard-12ft-box-truck', origin: 'a', destination: 'b', verdict: 'OK', notes: '' })),
  },
  'toll-spot-check.json': {
    checked_by: 'ops',
    checked_at: '2027-01-22',
    routes: Array.from({ length: 20 }, (_, i) => ({ route_ref: `r-${i}`, vehicle_class: '5 axles', estimate_usd: i % 2 ? 11 : 10, actual_usd: 10, actual_source: 'posted rate table' })),
    documented_mean_abs_error_pct: 5,
    writeup_ref: 'docs/gate/toll-spot-check.md',
  },
  'camera-registry-audit.json': { audited_by: 'rights', audited_at: '2027-01-10', registry_version: 'error' in world.cameras ? 'x' : world.cameras.version, notes: 'no embeds' },
  'destination-spot-check.json': {
    checked_by: 'ops',
    checked_at: '2027-01-25',
    phone_widths_pt: [375, 393, 430],
    facilities: facilities.map((f) => ({ facility_id: f.id, entrance_id: f.truck_entrances[0]!.id, confirmed_by: 'IMAGERY', evidence_ref: `docs/gate/destinations/${f.id}.md`, kbyg_renders_at_phone_width: true })),
  },
  'port-pilot.json': {
    beta_started_at: '2027-01-05',
    invited_drivers: 40,
    directory_version: 'fx-terminals',
    directory_verified_by: 'ops',
    directory_verified_at: '2027-01-04',
    wait_estimates_with_confidence: true,
    wait_estimate_check_ref: 'docs/gate/port-pilot.md',
    privacy_review: { reviewed_by: 'privacy', reviewed_at: '2027-01-03', doc_ref: 'docs/gate/gps-privacy-review.md' },
  },
  'device-checks.json': { checks: [device('ios'), device('android')] },
  'cost-actuals.json': {
    period_start: '2027-01-05',
    period_end: '2027-02-05',
    active_drivers: 40,
    route_sessions: 2000,
    total_cost_usd: 1000,
    by_provider_usd: { tolls: 400, tiles: 600 },
    cost_per_active_driver_usd: 25,
    cost_per_route_session_usd: 0.5,
    source_reports: ['docs/gate/costs/week-1.md'],
    advertiser_demand: { inquiries: 12, signed: 2, evidence_ref: 'docs/gate/advertiser-demand.md' },
  },
  'app-store.json': {
    privacy_policy_url: 'https://drayvision.example/privacy',
    privacy_policy_covers: ['GPS_AGGREGATION', 'CONTRIBUTED_PHOTOS'],
    ios_location_justification_ref: 'apps/mobile/ios/DrayVision/Info.plist',
    android_location_justification_ref: 'docs/gate/play.md',
    distracted_driving_posture_ref: 'docs/SAFETY.md',
    reviewed_by: 'legal',
    reviewed_at: '2027-01-28',
  },
});

const run = (files = complete(), w: GateWorld = world) => evaluateGate(w, readEvidence(evidenceDir(files)));
const tweak = (file: string, change: (b: Record<string, unknown>) => void) => {
  const files = complete();
  change(files[file]!);
  return run(files);
};

describe('with complete evidence', () => {
  it('every item passes, and the report says so', () => {
    const r = run();
    expect(r.items.filter((i) => i.status !== 'PASS').map((i) => `${i.n}: ${textOf(r, i.n)}`)).toEqual([]);
    expect(r.passed).toBe(true);
    expect(formatGate(r)).toMatch(/RESULT: ALL 12 PASS/);
    expect(textOf(r, 4)).toMatch(/mean absolute error 5\.0% \(max 10\.0%\), as documented/);
    expect(textOf(r, 9)).toMatch(/\$25\.00 per active driver \(40\), \$0\.500 per route session \(2000\)/);
  });
});

type Body = Record<string, unknown>;
type Case = [label: string, file: string, change: (b: Body) => void, item: number, why: RegExp];

describe('every threshold is enforced on its own', () => {
  const cases: Case[] = [
    ['route review: 49 routes', 'route-review.json', (b: Body) => void (b.routes as unknown[]).pop(), 3, /at least 50 are required/],
    ['route review: one profile only', 'route-review.json', (b: Body) => void (b.routes as Array<{ profile: string }>).forEach((r) => (r.profile = 'tall-40ft-container-rig')), 3, /review them across profiles/],
    ['route review: one critical miss', 'route-review.json', (b: Body) => void ((b.routes as Array<{ verdict: string }>)[7]!.verdict = 'CRITICAL_MISS'), 3, /1 critical miss/],
    ['route review: not independent', 'route-review.json', (b: Body) => void (b.independent = false), 3, /does not match the evidence format/],
    ['tolls: 19 routes', 'toll-spot-check.json', (b: Body) => void (b.routes as unknown[]).pop(), 4, /at least 20 are required/],
    ['tolls: error rate not as documented', 'toll-spot-check.json', (b: Body) => void (b.documented_mean_abs_error_pct = 1), 4, /documented error 1% but the entries give 5\.0%/],
    ['costs: 29-day beta', 'cost-actuals.json', (b: Body) => void (b.period_end = '2027-02-03'), 9, /at least 30 are required/],
    ['costs: over the pilot budget', 'cost-actuals.json', (b: Body) => void Object.assign(b, { total_cost_usd: 4000, cost_per_active_driver_usd: 100, cost_per_route_session_usd: 2 }), 9, /over the pilot budget/],
    ['costs: per-driver figure does not follow', 'cost-actuals.json', (b: Body) => void (b.cost_per_active_driver_usd = 2), 9, /do not follow from the totals/],
    ['devices: no Android', 'device-checks.json', (b: Body) => void (b.checks as unknown[]).pop(), 8, /no Android device passed every step/],
    ['devices: simulator', 'device-checks.json', (b: Body) => void ((b.checks as Array<Record<string, unknown>>)[0]!.real_device_in_vehicle = false), 8, /does not match the evidence format/],
    ['devices: a failed step', 'device-checks.json', (b: Body) => void ((b.checks as Array<{ steps: Record<string, string> }>)[0]!.steps['gps-lost-stays-locked'] = 'FAIL'), 8, /failed: ios iPhone 15: gps-lost-stays-locked/],
    ['destinations: 29 facilities', 'destination-spot-check.json', (b: Body) => void (b.facilities as unknown[]).pop(), 6, /at least 30 are required/],
    ['destinations: KBYG broke at phone width', 'destination-spot-check.json', (b: Body) => void ((b.facilities as Array<Record<string, unknown>>)[3]!.kbyg_renders_at_phone_width = false), 6, /did not render at phone width for: fac-3/],
    ['destinations: an entrance that is not verified data', 'destination-spot-check.json', (b: Body) => void ((b.facilities as Array<Record<string, unknown>>)[0]!.entrance_id = 'made-up'), 6, /not a verified entrance in data\/facilities: fac-0\/made-up/],
    ['corpus: comparison on an old corpus', 'provider-comparison.json', (b: Body) => void (b.corpus_version = '2026-01-01.0'), 1, /comparison used corpus 2026-01-01\.0/],
    ['corpus: an OD case not run on the live router', 'routing-run.json', (b: Body) => void (b.od_cases as unknown[]).pop(), 1, /OD cases not run/],
    ['gaps: one known gap unaccounted for', 'known-gaps.json', (b: Body) => void (b.gaps as unknown[]).pop(), 2, /known gaps not accounted for/],
    ['cameras: audit of an older registry', 'camera-registry-audit.json', (b: Body) => void (b.registry_version = 'old'), 5, /audit it again/],
    ['port: directory changed since the beta verified it', 'port-pilot.json', (b: Body) => void (b.directory_version = 'older'), 7, /the beta verified directory older/],
    ['app store: policy misses contributed photos', 'app-store.json', (b: Body) => void (b.privacy_policy_covers = ['GPS_AGGREGATION']), 11, /must cover GPS aggregation AND contributed photos/],
    ['an example file copied as-is', 'app-store.json', (b: Body) => void (b._example = 'EXAMPLE ONLY'), 11, /does not match the evidence format/],
    ['a date in the future', 'route-review.json', (b: Body) => void (b.reviewed_at = '2027-06-01'), 3, /is in the future/],
  ];
  it.each(cases)('%s → FAIL', (_label, file, change, n, why) => {
    const r = tweak(file, change);
    expect(statusOf(r, n)).toBe('FAIL');
    expect(textOf(r, n)).toMatch(why);
    expect(r.passed).toBe(false);
  });

  it('a missing file is NEEDS_EVIDENCE (never a pass), and broken JSON is a FAIL', () => {
    const files = complete();
    delete files['toll-spot-check.json'];
    expect(statusOf(run(files), 4)).toBe('NEEDS_EVIDENCE');
    const broken = evaluateGate(world, readEvidence(evidenceDir({ ...complete(), 'device-checks.json': '{ not json' })));
    expect(textOf(broken, 8)).toMatch(/not valid JSON/);
  });

  it('a reference to a write-up that does not exist fails', () => {
    const r = run(complete(), { ...world, refExists: (ref) => !ref.includes('toll-spot-check.md') });
    expect(textOf(r, 4)).toMatch(/writeup_ref "docs\/gate\/toll-spot-check.md" does not exist/);
  });

  it('an active safety pull-back blocks the gate until it is lifted with evidence', () => {
    const w: GateWorld = {
      ...world,
      rollout: {
        files: {
          ...(world.rollout as { files: NonNullable<Extract<GateWorld['rollout'], { files: unknown }>['files']> }).files,
          pullbacks: { version: 'pb', pullbacks: [{ id: 'pb-1', status: 'ACTIVE', scope: { kind: 'ALL' }, what_happened: 'x', incident_ref: 'i', since: '2027-02-01T00:00:00.000Z', recorded_by: 'r' }] },
        },
        problems: [],
      },
    };
    expect(textOf(run(complete(), w), 0)).toMatch(/FAIL: active safety pull-back\(s\): pb-1/);
  });

  it('advertiser inventory opened without the FEATURE_EXPANSION approval fails item 10', () => {
    const w: GateWorld = { ...world, pilot: { ...world.pilot, rollout: { ...world.pilot.rollout, stage: 'FEATURE_EXPANSION' } } };
    expect(statusOf(run(complete(), w), 10)).toBe('FAIL');
  });
});

describe('stage approvals rest on evidence, in order', () => {
  type Rollout = GateWorld['pilot']['rollout'];
  const approval = (approvedAt: string, evidenceRef: string) => ({ approvedAt, approvedBy: 'owner', evidenceRef });
  const REPORT = 'docs/gate/reports/pilot-gate.json';
  const at = (stage: Rollout['stage'], approvals: Partial<Rollout['stageApprovals']>, reports: Record<string, string> = { [REPORT]: JSON.stringify({ passed: true }) }): GateWorld => ({
    ...world,
    pilot: { ...world.pilot, rollout: { ...world.pilot.rollout, stage, stageApprovals: { ...world.pilot.rollout.stageApprovals, ...approvals } } },
    readRef: (ref) => reports[ref] ?? null,
  });

  it('the PILOT approval must point at a saved gate report that passed', () => {
    const ok = run(complete(), at('PILOT', { PILOT: approval('2027-02-25', REPORT) }));
    expect(statusOf(ok, 0)).toBe('PASS');
    expect(textOf(ok, 0)).toMatch(/pilot PILOT approval \(2027-02-25, owner\) rests on a passed gate report/);

    const notPassed = run(complete(), at('PILOT', { PILOT: approval('2027-02-25', REPORT) }, { [REPORT]: JSON.stringify({ passed: false }) }));
    expect(textOf(notPassed, 0)).toMatch(/FAIL: pilot rollout\.stageApprovals\.PILOT\.evidenceRef must be a saved `npm run gate -- --json` report that passed/);

    const notJson = run(complete(), at('PILOT', { PILOT: approval('2027-02-25', 'docs/GO_LIVE.md') }, { 'docs/GO_LIVE.md': '# not a report' }));
    expect(statusOf(notJson, 0)).toBe('FAIL');

    const missing = run(complete(), { ...at('PILOT', { PILOT: approval('2027-02-25', 'nowhere.json') }), refExists: (ref) => ref !== 'nowhere.json' });
    expect(textOf(missing, 0)).toMatch(/evidenceRef "nowhere\.json" does not exist/);

    const future = run(complete(), at('PILOT', { PILOT: approval('2027-04-01', REPORT) }));
    expect(textOf(future, 0)).toMatch(/stageApprovals\.PILOT: date 2027-04-01 is in the future/);
  });

  it('advertiser inventory opens only with a FEATURE_EXPANSION approval given after the pilot', () => {
    const pilotApproved = { PILOT: approval('2027-02-01', REPORT) };
    const sameDay = run(complete(), at('FEATURE_EXPANSION', { ...pilotApproved, FEATURE_EXPANSION: approval('2027-02-01', 'docs/gate/pilot-stable.md') }));
    expect(statusOf(sameDay, 10)).toBe('FAIL');
    expect(textOf(sameDay, 0)).toMatch(/FEATURE_EXPANSION\.approvedAt 2027-02-01 must come after the PILOT approval \(2027-02-01\)/);

    const later = run(complete(), at('FEATURE_EXPANSION', { ...pilotApproved, FEATURE_EXPANSION: approval('2027-02-20', 'docs/gate/pilot-stable.md') }));
    expect(statusOf(later, 0)).toBe('PASS');
    expect(statusOf(later, 10)).toBe('PASS');
    expect(textOf(later, 10)).toMatch(/pilot: advertiser inventory opened with the FEATURE_EXPANSION approval \(2027-02-20, docs\/gate\/pilot-stable\.md\), after the PILOT approval \(2027-02-01\)/);
  });
});
