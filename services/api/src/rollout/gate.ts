import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stageAtLeast, type Facility, type TerminalRecord } from '@drayvision/shared';
import { z } from 'zod';
import { loadConfig, type AppConfig } from '../../config/index.js';
import { loadData } from '../data.js';
import { fromRoot } from '../paths.js';
import { TerminalDirectory } from '../ports/directory.js';
import { loadCameraRegistry, type CameraRegistryEntry } from '../rights/cameras.js';
import { GoldenCorpusSchema, runGeometryCases, type GoldenCorpus, type GoldenResult } from '../safety/golden.js';
import { goldenCorpusPath, rolloutRefs } from './refs.js';
import { readRolloutFiles, rolloutProblems, type RolloutFiles } from './service.js';

/**
 * Phase 14: the go-live gate (`npm run gate`, docs/GO_LIVE.md).
 *
 * DrayVision does not launch turn-by-turn because the code is finished. It launches when every
 * checklist item below is true. Each item is decided from what the repository can check itself
 * (the golden corpus against the served restriction data, the camera registry, the rollout files,
 * the pilot config, the native permission strings) plus evidence files a person writes in
 * docs/gate/ after doing the work. Nothing here fills evidence in, and an item never passes on a
 * missing file: no evidence → NEEDS_EVIDENCE; evidence that doesn't meet the bar → FAIL.
 */
export type GateStatus = 'PASS' | 'FAIL' | 'NEEDS_EVIDENCE';
export interface GateCheck {
  status: GateStatus;
  text: string;
}
export interface GateItem {
  n: number;
  title: string;
  status: GateStatus;
  checks: GateCheck[];
}
export interface GateReport {
  generated_at: string;
  config: 'pilot';
  versions: { corpus: string; restrictions: string; camera_registry: string; terminal_directory: string; facilities: string; rollout: string };
  stage: AppConfig['rollout']['stage'];
  items: GateItem[];
  passed: boolean;
  counts: Record<GateStatus, number>;
}

// ---- evidence formats (docs/gate/*.json) — strict: an example file copied as-is never validates ----
const Day = z.iso.date();
const Person = z.string().min(1);
/** A repo-relative path (must exist; "#anchor" allowed) or an https URL. */
const Ref = z.string().min(1);

export const RoutingRunSchema = z
  .object({
    ran_at: z.iso.datetime({ offset: true }),
    ran_by: Person,
    /** What was run, e.g. "make routing-nynj" (the real NY/NJ graph and restriction dataset). */
    command: z.string().min(1),
    corpus_version: z.string().min(1),
    restrictions_version: z.string().min(1),
    routing_graph: z.string().min(1),
    routing_engine: z.string().min(1),
    /** Every origin–destination golden case, per profile, against the live router. */
    od_cases: z.array(z.object({ case_id: z.string().min(1), profile: z.string().min(1), passed: z.boolean() }).strict()).min(1),
    log_ref: Ref,
  })
  .strict();

export const ProviderComparisonSchema = z
  .object({
    /** The commercial routing provider compared against, and the exact product / API used. */
    provider: z.string().min(1),
    provider_api: z.string().min(1),
    compared_at: Day,
    compared_by: Person,
    corpus_version: z.string().min(1),
    cases: z
      .array(
        z
          .object({ case_id: z.string().min(1), profile: z.string().min(1), drayvision: z.string().min(1), provider_result: z.string().min(1), agrees: z.boolean(), note: z.string() })
          .strict(),
      )
      .min(1),
    /** The written comparison (a repo file). */
    writeup_ref: Ref,
  })
  .strict();

export const KnownGapsReviewSchema = z
  .object({
    restrictions_version: z.string().min(1),
    reviewed_by: Person,
    reviewed_at: Day,
    gaps: z.array(z.object({ gap: z.string().min(1), disposition: z.enum(['FIXED', 'MITIGATED', 'ACCEPTED_WITH_NOTICE']), explanation: z.string().min(1) }).strict()),
  })
  .strict();

export const RouteReviewSchema = z
  .object({
    reviewer: Person,
    /** The reviewer did not build the routing or safety layer. */
    independent: z.literal(true),
    reviewed_at: Day,
    restrictions_version: z.string().min(1),
    routes: z.array(
      z
        .object({
          validation_id: z.string().min(1),
          profile: z.string().min(1),
          origin: z.string().min(1),
          destination: z.string().min(1),
          verdict: z.enum(['OK', 'MINOR_ISSUE', 'CRITICAL_MISS']),
          notes: z.string(),
        })
        .strict(),
    ),
  })
  .strict();

export const TollSpotCheckSchema = z
  .object({
    checked_by: Person,
    checked_at: Day,
    routes: z.array(
      z
        .object({
          route_ref: z.string().min(1),
          vehicle_class: z.string().min(1),
          estimate_usd: z.number().nonnegative(),
          actual_usd: z.number().nonnegative(),
          /** The posted rate table, receipt or statement the actual toll came from. */
          actual_source: Ref,
        })
        .strict(),
    ),
    /** The error rate as written up; the gate recomputes it and they must agree. */
    documented_mean_abs_error_pct: z.number().nonnegative(),
    writeup_ref: Ref,
  })
  .strict();

export const CameraRegistryAuditSchema = z
  .object({
    audited_by: Person,
    audited_at: Day,
    /** The camera registry version the audit covered (any later change needs a new audit). */
    registry_version: z.string().min(1),
    notes: z.string(),
  })
  .strict();

export const DestinationSpotCheckSchema = z
  .object({
    checked_by: Person,
    checked_at: Day,
    /** Phone widths (pt) Know Before You Go was checked at. */
    phone_widths_pt: z.array(z.number().int().positive()).min(1),
    facilities: z.array(
      z
        .object({
          facility_id: z.string().min(1),
          entrance_id: z.string().min(1),
          confirmed_by: z.enum(['IMAGERY', 'DRIVER_REPORT']),
          evidence_ref: Ref,
          kbyg_renders_at_phone_width: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();

export const PortPilotSchema = z
  .object({
    beta_started_at: Day,
    invited_drivers: z.number().int().positive(),
    directory_version: z.string().min(1),
    directory_verified_by: Person,
    directory_verified_at: Day,
    /** Every wait estimate the beta showed carried its confidence label. */
    wait_estimates_with_confidence: z.literal(true),
    wait_estimate_check_ref: Ref,
    privacy_review: z.object({ reviewed_by: Person, reviewed_at: Day, doc_ref: Ref }).strict(),
  })
  .strict();

/**
 * One step per parked-only surface the app gates (apps/mobile/src/safety/parkedGate.tsx
 * PARKED_SURFACES — a test keeps the two lists in step), plus how the lock is entered and left.
 */
export const DEVICE_STEPS = [
  'moving-navigation-only',
  'moving-cameras-locked',
  'moving-previews-locked',
  'moving-uploads-locked',
  'moving-sponsored-locked',
  'moving-directory-locked',
  'moving-profile-edit-locked',
  'driver-says-driving-locks',
  'gps-lost-stays-locked',
  'parked-unlocks',
] as const;

export const DeviceChecksSchema = z
  .object({
    checks: z.array(
      z
        .object({
          platform: z.enum(['ios', 'android']),
          device_model: z.string().min(1),
          os_version: z.string().min(1),
          app_build: z.string().min(1),
          tested_by: Person,
          tested_at: Day,
          /** On a real device in a real vehicle — not a simulator. */
          real_device_in_vehicle: z.literal(true),
          steps: z.record(z.enum(DEVICE_STEPS), z.enum(['PASS', 'FAIL'])),
          notes: z.string(),
        })
        .strict(),
    ),
  })
  .strict();

export const CostActualsSchema = z
  .object({
    period_start: Day,
    period_end: Day,
    active_drivers: z.number().int().positive(),
    route_sessions: z.number().int().positive(),
    total_cost_usd: z.number().nonnegative(),
    by_provider_usd: z.record(z.string(), z.number().nonnegative()),
    cost_per_active_driver_usd: z.number().nonnegative(),
    cost_per_route_session_usd: z.number().nonnegative(),
    /** The Phase 13 weekly cost reports the totals come from. */
    source_reports: z.array(Ref).min(1),
    /** Real advertiser demand, not assumed. */
    advertiser_demand: z.object({ inquiries: z.number().int().nonnegative(), signed: z.number().int().nonnegative(), evidence_ref: Ref }).strict(),
  })
  .strict();

export const AppStoreSchema = z
  .object({
    privacy_policy_url: z.url().startsWith('https://'),
    privacy_policy_covers: z.array(z.enum(['GPS_AGGREGATION', 'CONTRIBUTED_PHOTOS'])),
    ios_location_justification_ref: Ref,
    android_location_justification_ref: Ref,
    distracted_driving_posture_ref: Ref,
    reviewed_by: Person,
    reviewed_at: Day,
  })
  .strict();

export const EVIDENCE_FILES = {
  routingRun: ['routing-run.json', RoutingRunSchema],
  providerComparison: ['provider-comparison.json', ProviderComparisonSchema],
  knownGaps: ['known-gaps.json', KnownGapsReviewSchema],
  routeReview: ['route-review.json', RouteReviewSchema],
  tollSpotCheck: ['toll-spot-check.json', TollSpotCheckSchema],
  cameraAudit: ['camera-registry-audit.json', CameraRegistryAuditSchema],
  destinationSpotCheck: ['destination-spot-check.json', DestinationSpotCheckSchema],
  portPilot: ['port-pilot.json', PortPilotSchema],
  deviceChecks: ['device-checks.json', DeviceChecksSchema],
  costActuals: ['cost-actuals.json', CostActualsSchema],
  appStore: ['app-store.json', AppStoreSchema],
} as const;
type EvidenceKey = keyof typeof EVIDENCE_FILES;
type EvidenceOf<K extends EvidenceKey> = z.infer<(typeof EVIDENCE_FILES)[K][1]>;
export type Evidence<K extends EvidenceKey> = { state: 'missing'; file: string } | { state: 'invalid'; file: string; problems: string[] } | { state: 'ok'; file: string; data: EvidenceOf<K> };
export type EvidenceSet = { [K in EvidenceKey]: Evidence<K> };

export function readEvidence(dir: string): EvidenceSet {
  const out: Partial<Record<EvidenceKey, Evidence<EvidenceKey>>> = {};
  for (const [key, [file, schema]] of Object.entries(EVIDENCE_FILES) as Array<[EvidenceKey, (typeof EVIDENCE_FILES)[EvidenceKey]]>) {
    const path = join(dir, file);
    const shown = `docs/gate/${file}`;
    if (!existsSync(path)) {
      out[key] = { state: 'missing', file: shown };
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch (e) {
      out[key] = { state: 'invalid', file: shown, problems: [`not valid JSON: ${e instanceof Error ? e.message : String(e)}`] };
      continue;
    }
    const parsed = (schema as z.ZodType).safeParse(raw);
    out[key] = parsed.success
      ? ({ state: 'ok', file: shown, data: parsed.data } as Evidence<EvidenceKey>)
      : { state: 'invalid', file: shown, problems: parsed.error.issues.slice(0, 8).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`) };
  }
  return out as EvidenceSet;
}

// ---- what the repository itself says -------------------------------------------------------
export interface GateWorld {
  now: Date;
  pilot: AppConfig;
  /** The rollout section prod would start with (prod refuses to boot until its budget is set; inspected with a placeholder). */
  prodRollout: AppConfig['rollout'];
  corpus: GoldenCorpus;
  geometryResults: GoldenResult[];
  restrictions: { version: string; knownGaps: string[] };
  facilities: { version: string; records: Facility[] };
  terminals: { version: string; records: readonly TerminalRecord[] };
  cameras: { version: string; entries: readonly CameraRegistryEntry[] } | { error: string };
  rollout: { files: RolloutFiles; problems: string[] } | { error: string };
  routingGraph: string;
  /** Native permission strings (null = file missing). */
  iosInfoPlist: string | null;
  androidManifest: string | null;
  /** Does a reference exist (an https URL, or a repo-relative path; "#anchor" allowed)? */
  refExists: (ref: string) => boolean;
  /** The text of a repo-relative reference (null for a URL or a missing file). */
  readRef: (ref: string) => string | null;
}

export function loadGateWorld(now = new Date()): GateWorld {
  const pilot = loadConfig('pilot', {}, {});
  const prodRollout = loadConfig('prod', { budgets: { monthlyUsd: { total: 1 } } }, {}).rollout;
  const data = loadData(pilot);
  const corpus = GoldenCorpusSchema.parse(JSON.parse(readFileSync(goldenCorpusPath(pilot), 'utf8')));
  const current = data.restrictions.current;
  let cameras: GateWorld['cameras'];
  try {
    const reg = loadCameraRegistry(pilot.cameras.registryFiles, { environment: 'pilot', minRefreshIntervalSeconds: pilot.cameras.minRefreshIntervalSeconds });
    cameras = { version: reg.version, entries: reg.entries };
  } catch (e) {
    cameras = { error: e instanceof Error ? e.message : String(e) };
  }
  let rollout: GateWorld['rollout'];
  try {
    const files = readRolloutFiles(pilot.rollout);
    rollout = { files, problems: rolloutProblems(files, rolloutRefs(pilot, data)) };
  } catch (e) {
    rollout = { error: e instanceof Error ? e.message : String(e) };
  }
  const dir = TerminalDirectory.load(pilot.ports.directoryFiles);
  const read = (p: string): string | null => (existsSync(fromRoot(p)) ? readFileSync(fromRoot(p), 'utf8') : null);
  return {
    now,
    pilot,
    prodRollout,
    corpus,
    geometryResults: runGeometryCases(corpus, current, pilot.safety, now),
    restrictions: { version: current.version, knownGaps: current.known_gaps },
    facilities: { version: data.facilitiesVersion, records: data.facilities },
    terminals: { version: dir.version, records: dir.records },
    cameras,
    rollout,
    routingGraph: data.routingGraphVersion,
    iosInfoPlist: read('apps/mobile/ios/DrayVision/Info.plist'),
    androidManifest: read('apps/mobile/android/app/src/main/AndroidManifest.xml'),
    refExists: (ref) => /^https:\/\//.test(ref) || existsSync(fromRoot(ref.split('#')[0]!)),
    readRef: (ref) => (/^https:\/\//.test(ref) ? null : read(ref.split('#')[0]!)),
  };
}

// ---- the checklist ---------------------------------------------------------------------------
const pass = (text: string): GateCheck => ({ status: 'PASS', text });
const fail = (text: string): GateCheck => ({ status: 'FAIL', text });
const needs = (text: string): GateCheck => ({ status: 'NEEDS_EVIDENCE', text });
const check = (ok: boolean, yes: string, no: string): GateCheck => (ok ? pass(yes) : fail(no));

/** Missing → NEEDS_EVIDENCE with what to write; invalid → FAIL with the problems; ok → the checks. */
function withEvidence<K extends EvidenceKey>(e: Evidence<K>, what: string, then: (d: EvidenceOf<K>) => GateCheck[]): GateCheck[] {
  if (e.state === 'missing') return [needs(`${e.file} is missing — ${what}`)];
  if (e.state === 'invalid') return [fail(`${e.file} does not match the evidence format: ${e.problems.join('; ')}`)];
  return then(e.data);
}

const DAY_MS = 86_400_000;
const notFuture = (w: GateWorld, file: string, ...days: string[]): GateCheck[] =>
  days.filter((d) => Date.parse(d) > w.now.getTime() + DAY_MS).map((d) => fail(`${file}: date ${d} is in the future`));
const refsExist = (w: GateWorld, file: string, refs: Array<[string, string]>): GateCheck[] =>
  refs.filter(([, r]) => !w.refExists(r)).map(([field, r]) => fail(`${file}: ${field} "${r}" does not exist in the repository`));

/** Every (case, profile) pair of the corpus's origin–destination cases. */
const odPairs = (c: GoldenCorpus): string[] => c.cases.flatMap((k) => (k.kind === 'od' ? k.expect.map((e) => `${k.id} [${e.profile}]`) : []));

const item = (n: number, title: string, checks: GateCheck[]): GateItem => ({
  n,
  title,
  checks,
  status: checks.some((c) => c.status === 'FAIL') ? 'FAIL' : checks.some((c) => c.status === 'NEEDS_EVIDENCE') ? 'NEEDS_EVIDENCE' : 'PASS',
});

const LATER_STAGES = ['PILOT', 'FEATURE_EXPANSION', 'NATIONAL'] as const;

/**
 * The approvals behind a stage past the closed beta. The config loader only requires them to be
 * recorded; here each one must point at evidence that exists, the PILOT approval at a saved gate
 * report that passed, and each later approval must come after the one before it (advertiser
 * inventory never opens before the pilot is stable).
 */
function approvalChecks(w: GateWorld, env: 'pilot' | 'prod', r: AppConfig['rollout']): GateCheck[] {
  const out: GateCheck[] = [];
  let prev: { stage: string; at: string } | null = null;
  for (const s of LATER_STAGES) {
    if (!stageAtLeast(r.stage, s)) break;
    const a = r.stageApprovals[s];
    if (!a) {
      out.push(fail(`${env} is at ${r.stage} without the ${s} approval`));
      break;
    }
    const field = `${env} rollout.stageApprovals.${s}`;
    if (!w.refExists(a.evidenceRef)) out.push(fail(`${field}.evidenceRef "${a.evidenceRef}" does not exist`));
    else if (s === 'PILOT') {
      let passed = false;
      try {
        const text = w.readRef(a.evidenceRef);
        passed = text !== null && (JSON.parse(text) as { passed?: unknown }).passed === true;
      } catch {
        passed = false;
      }
      out.push(check(passed, `${env} PILOT approval (${a.approvedAt}, ${a.approvedBy}) rests on a passed gate report: ${a.evidenceRef}`, `${field}.evidenceRef must be a saved \`npm run gate -- --json\` report that passed — "${a.evidenceRef}" is not`));
    } else out.push(pass(`${env} ${s} approval recorded (${a.approvedAt}, ${a.approvedBy}, ${a.evidenceRef})`));
    if (prev && !(Date.parse(a.approvedAt) > Date.parse(prev.at))) out.push(fail(`${field}.approvedAt ${a.approvedAt} must come after the ${prev.stage} approval (${prev.at})`));
    out.push(...notFuture(w, field, a.approvedAt));
    prev = { stage: s, at: a.approvedAt };
  }
  return out;
}

export function evaluateGate(w: GateWorld, ev: EvidenceSet): GateReport {
  const items: GateItem[] = [];
  const corpusV = w.corpus.corpus_version;

  // 0 — the rollout data the pilot boots with (not on the spec's list, but nothing launches without it)
  {
    const checks: GateCheck[] = [];
    if ('error' in w.rollout) checks.push(fail(`data/rollout cannot be read: ${w.rollout.error}`));
    else {
      const { files, problems } = w.rollout;
      checks.push(check(problems.length === 0, `data/rollout valid against the served data (coverage ${files.coverage.version}, pull-backs ${files.pullbacks.version}, camera audit ${files.cameraAudit.version})`, `data/rollout: ${problems.join('; ')}`));
      const corridors = files.coverage.entries.filter((e) => e.kind === 'CORRIDOR').length;
      checks.push(
        corridors > 0
          ? pass(`${corridors} covered corridor(s) listed for the closed beta`)
          : needs('no covered corridor is listed in data/rollout/coverage.json — the closed beta would be planning-only everywhere (add corridors only with their golden cases and route review)'),
      );
      const activePb = files.pullbacks.pullbacks.filter((p) => p.status === 'ACTIVE');
      checks.push(activePb.length === 0 ? pass('no active safety pull-backs') : fail(`active safety pull-back(s): ${activePb.map((p) => p.id).join(', ')} — re-pass the gate items they touch, then lift them with evidence`));
    }
    checks.push(check(w.pilot.rollout.requireCoverage && w.pilot.rollout.requireCameraAudit, 'pilot config enforces coverage and camera audits', 'pilot config must enforce coverage and camera audits'));
    checks.push(pass(`pilot starts at ${w.pilot.rollout.stage}; prod at ${w.prodRollout.stage} (later stages need their recorded approvals)`));
    checks.push(...approvalChecks(w, 'pilot', w.pilot.rollout), ...approvalChecks(w, 'prod', w.prodRollout));
    items.push(item(0, 'Rollout data & stage', checks));
  }

  // 1 — low-cost stack prototype proven
  items.push(
    item(1, 'Low-cost stack prototype proven (pilot-region routes + commercial comparison)', [
      ...withEvidence(ev.routingRun, 'record a run of the NY/NJ routing suite (make routing-nynj: the real graph and restriction dataset): every OD golden case per profile', (d) => {
        const ran = new Set(d.od_cases.map((c) => `${c.case_id} [${c.profile}]`));
        const missing = odPairs(w.corpus).filter((p) => !ran.has(p));
        const failed = d.od_cases.filter((c) => !c.passed).map((c) => `${c.case_id} [${c.profile}]`);
        return [
          check(d.corpus_version === corpusV, `routing run used corpus ${corpusV}`, `routing run used corpus ${d.corpus_version}, current is ${corpusV}: re-run it`),
          check(missing.length === 0, `every OD golden case ran against the live router (${ran.size})`, `OD cases not run: ${missing.join(', ')}`),
          check(failed.length === 0, 'every OD golden case passed on the live router', `OD cases failed on the live router: ${failed.join(', ')}`),
          ...refsExist(w, 'routing-run.json', [['log_ref', d.log_ref]]),
        ];
      }),
      ...withEvidence(ev.providerComparison, 'compare DrayVision with at least one commercial routing provider on the same golden corpus and write it up', (d) => {
        const ids = new Set(d.cases.map((c) => c.case_id));
        const missing = w.corpus.cases.map((c) => c.id).filter((id) => !ids.has(id));
        return [
          check(d.corpus_version === corpusV, `compared with ${d.provider} (${d.provider_api}) on corpus ${corpusV}`, `comparison used corpus ${d.corpus_version}, current is ${corpusV}`),
          check(missing.length === 0, `every corpus case compared (${d.cases.filter((c) => c.agrees).length}/${d.cases.length} agree)`, `corpus cases not compared: ${missing.join(', ')}`),
          ...refsExist(w, 'provider-comparison.json', [['writeup_ref', d.writeup_ref]]),
          ...notFuture(w, 'provider-comparison.json', d.compared_at),
        ];
      }),
    ]),
  );

  // 2 — golden corpus 100% incl. every must-reject case; no known gap unaccounted for
  {
    const failed = w.geometryResults.filter((r) => !r.passed);
    const mustReject = w.geometryResults.filter((r) => r.expected.startsWith('REJECT'));
    const checks: GateCheck[] = [
      check(
        failed.length === 0 && w.geometryResults.length > 0,
        `golden geometry cases ${w.geometryResults.length}/${w.geometryResults.length} pass against restrictions ${w.restrictions.version}, incl. ${mustReject.length} must-reject`,
        `golden geometry cases failing: ${failed.map((r) => `${r.case_id} [${r.profile}]`).join(', ')}`,
      ),
      check(mustReject.length > 0, 'the corpus has must-reject cases', 'the corpus has no must-reject case'),
    ];
    checks.push(
      ...(ev.routingRun.state === 'ok'
        ? [
            check(
              ev.routingRun.data.od_cases.every((c) => c.passed) && odPairs(w.corpus).every((p) => ev.routingRun.state === 'ok' && ev.routingRun.data.od_cases.some((c) => `${c.case_id} [${c.profile}]` === p)),
              `OD golden cases pass on the live router (${odPairs(w.corpus).length})`,
              'OD golden cases did not all run and pass on the live router (see item 1)',
            ),
          ]
        : [needs(`the ${odPairs(w.corpus).length} origin–destination golden cases need the live router: docs/gate/routing-run.json (see item 1)`)]),
    );
    checks.push(
      ...withEvidence(ev.knownGaps, `account for each of the ${w.restrictions.knownGaps.length} known gaps of restrictions ${w.restrictions.version}`, (d) => {
        const covered = new Set(d.gaps.map((g) => g.gap));
        const open = w.restrictions.knownGaps.filter((g) => !covered.has(g));
        return [
          check(d.restrictions_version === w.restrictions.version, `known gaps reviewed for restrictions ${w.restrictions.version}`, `known gaps were reviewed for ${d.restrictions_version}, the served dataset is ${w.restrictions.version}`),
          check(open.length === 0, `every known gap accounted for (${w.restrictions.knownGaps.length})`, `known gaps not accounted for: ${open.map((g) => `"${g.slice(0, 60)}…"`).join(', ')}`),
          ...notFuture(w, 'known-gaps.json', d.reviewed_at),
        ];
      }),
    );
    items.push(item(2, 'Golden corpus 100%, every must-reject case, no unaccounted gap', checks));
  }

  // 3 — independent route-safety review
  items.push(
    item(
      3,
      'Independent route-safety review (≥50 pilot routes, across profiles, zero critical misses)',
      withEvidence(ev.routeReview, 'an independent reviewer checks ≥50 pilot-region routes across profiles', (d) => {
        const ids = d.routes.map((r) => r.validation_id);
        const profiles = new Set(d.routes.map((r) => r.profile));
        const critical = d.routes.filter((r) => r.verdict === 'CRITICAL_MISS');
        return [
          check(d.routes.length >= 50, `${d.routes.length} routes reviewed by ${d.reviewer}`, `${d.routes.length} routes reviewed — at least 50 are required`),
          check(profiles.size >= 2, `across ${profiles.size} truck profiles`, `routes cover ${profiles.size} profile(s) — review them across profiles`),
          check(new Set(ids).size === ids.length, 'each route reviewed once', 'a validation id is listed more than once'),
          check(critical.length === 0, 'zero critical misses', `${critical.length} critical miss(es): ${critical.map((r) => r.validation_id).join(', ')} — pull back what they touch (data/rollout/pullbacks.json), fix, re-review`),
          ...notFuture(w, 'route-review.json', d.reviewed_at),
        ];
      }),
    ),
  );

  // 4 — toll spot-check
  items.push(
    item(
      4,
      'Toll spot-check (≥20 pilot routes vs actual tolls, error rate documented)',
      withEvidence(ev.tollSpotCheck, 'compare ≥20 pilot routes’ toll estimates with posted / charged tolls and write up the error rate', (d) => {
        const errs = d.routes.map((r) => (r.actual_usd === 0 ? (r.estimate_usd === 0 ? 0 : 100) : (Math.abs(r.estimate_usd - r.actual_usd) / r.actual_usd) * 100));
        const mean = errs.length ? errs.reduce((a, b) => a + b, 0) / errs.length : 0;
        return [
          check(d.routes.length >= 20, `${d.routes.length} routes checked`, `${d.routes.length} routes checked — at least 20 are required`),
          check(
            Math.abs(mean - d.documented_mean_abs_error_pct) <= 0.1,
            `mean absolute error ${mean.toFixed(1)}% (max ${Math.max(0, ...errs).toFixed(1)}%), as documented`,
            `documented error ${d.documented_mean_abs_error_pct}% but the entries give ${mean.toFixed(1)}%`,
          ),
          ...refsExist(w, 'toll-spot-check.json', [['writeup_ref', d.writeup_ref]]),
          ...notFuture(w, 'toll-spot-check.json', d.checked_at),
        ];
      }),
    ),
  );

  // 5 — camera rights registry audited
  {
    const checks: GateCheck[] = [];
    if ('error' in w.cameras) checks.push(fail(`the production camera registry does not load under pilot rules: ${w.cameras.error}`));
    else {
      const cams = w.cameras;
      const embeds = cams.entries.filter((c) => c.rights_status === 'AUTHORIZED_EMBED');
      const audits = 'error' in w.rollout ? [] : w.rollout.files.cameraAudit.audits;
      const stale = audits.filter((a) => {
        const c = cams.entries.find((x) => x.camera_id === a.camera_id);
        return !c || c.rights_status !== 'AUTHORIZED_EMBED' || c.source !== a.source || c.rights_evidence.authorized_by !== a.authorized_by || c.rights_evidence.terms_url !== a.terms_url || c.rights_evidence.agreement_ref !== a.agreement_ref;
      });
      const audited = embeds.filter((c) => audits.some((a) => a.camera_id === c.camera_id) && !stale.some((s) => s.camera_id === c.camera_id));
      checks.push(pass(`registry ${cams.version}: ${cams.entries.length} cameras, ${embeds.length} AUTHORIZED_EMBED (evidence checked at load), ${audited.length} audited for embedding; every other camera is link-only in production`));
      checks.push(check(stale.length === 0, 'every embed audit matches the camera’s current rights evidence', `embed audits that no longer match the registry: ${stale.map((s) => s.camera_id).join(', ')}`));
      checks.push(check(w.pilot.rollout.requireCameraAudit, 'pilot embeds only audited cameras', 'pilot config does not require camera audits'));
      checks.push(
        ...withEvidence(ev.cameraAudit, `audit the camera rights registry (version ${cams.version}) and sign it off`, (d) => [
          check(d.registry_version === cams.version, `registry ${cams.version} audited by ${d.audited_by} on ${d.audited_at}`, `the audit covered registry ${d.registry_version}; the current registry is ${cams.version} — audit it again`),
          ...notFuture(w, 'camera-registry-audit.json', d.audited_at),
        ]),
      );
    }
    items.push(item(5, 'Camera rights registry audited (embeds authorized with evidence; the rest link-only)', checks));
  }

  // 6 — Destination Preview spot-check
  {
    const verified = w.facilities.records.filter((f) => f.verification_state === 'VERIFIED' && f.truck_entrances.some((e) => e.verified_by));
    const checks: GateCheck[] = [check(verified.length >= 30, `${verified.length} facilities with verified truck entrances in data/facilities (${w.facilities.version})`, `data/facilities (${w.facilities.version}) has ${verified.length} facilities with verified entrances — 30 are needed to spot-check`)];
    checks.push(
      ...withEvidence(ev.destinationSpotCheck, 'confirm ≥30 facilities’ verified entrances against imagery or driver reports, and check Know Before You Go at phone width for each', (d) => {
        const ids = new Set(d.facilities.map((f) => f.facility_id));
        const unknown = d.facilities.filter((f) => !w.facilities.records.some((r) => r.id === f.facility_id && r.truck_entrances.some((e) => e.id === f.entrance_id && e.verified_by)));
        const notRendered = d.facilities.filter((f) => !f.kbyg_renders_at_phone_width);
        return [
          check(ids.size >= 30, `${ids.size} facilities confirmed`, `${ids.size} facilities confirmed — at least 30 are required`),
          check(unknown.length === 0, 'each confirmed entrance is a verified entrance in the served facility data', `not a verified entrance in data/facilities: ${unknown.map((f) => `${f.facility_id}/${f.entrance_id}`).join(', ')}`),
          check(notRendered.length === 0 && Math.min(...d.phone_widths_pt) <= 375, `Know Before You Go renders at phone width for all of them (checked at ${d.phone_widths_pt.join(', ')} pt)`, notRendered.length ? `Know Before You Go did not render at phone width for: ${notRendered.map((f) => f.facility_id).join(', ')}` : 'check Know Before You Go at the smallest supported phone width (375 pt)'),
          ...refsExist(w, 'destination-spot-check.json', d.facilities.map((f) => [`evidence_ref (${f.facility_id})`, f.evidence_ref] as [string, string])),
          ...notFuture(w, 'destination-spot-check.json', d.checked_at),
        ];
      }),
    );
    items.push(item(6, 'Destination Preview spot-check (≥30 facilities; KBYG at phone width)', checks));
  }

  // 7 — port pilot live in limited beta
  {
    const checks: GateCheck[] = [check(w.terminals.records.length > 0, `terminal directory ${w.terminals.version}: ${w.terminals.records.length} terminals, each with its source and verification`, `the terminal directory (${w.terminals.version}) is empty — verify the NY/NJ terminals first`)];
    checks.push(
      ...withEvidence(ev.portPilot, 'run the port pilot in the limited beta: verified directory, wait estimates with confidence labels, documented privacy review of GPS aggregation', (d) => [
        check(d.directory_version === w.terminals.version, `directory ${w.terminals.version} verified by ${d.directory_verified_by}`, `the beta verified directory ${d.directory_version}; the served directory is ${w.terminals.version}`),
        pass(`limited beta since ${d.beta_started_at} with ${d.invited_drivers} invited drivers; wait estimates carried confidence labels`),
        ...refsExist(w, 'port-pilot.json', [
          ['wait_estimate_check_ref', d.wait_estimate_check_ref],
          ['privacy_review.doc_ref', d.privacy_review.doc_ref],
        ]),
        ...notFuture(w, 'port-pilot.json', d.beta_started_at, d.directory_verified_at, d.privacy_review.reviewed_at),
      ]),
    );
    items.push(item(7, 'Port pilot live in limited beta (directory, confidence labels, GPS privacy review)', checks));
  }

  // 8 — parked-only gate on real devices
  items.push(
    item(
      8,
      'Parked-only gate verified on real iOS and Android devices',
      withEvidence(ev.deviceChecks, `drive with the app on a real iPhone and a real Android phone and record each step (${DEVICE_STEPS.join(', ')})`, (d) => {
        const complete = (p: 'ios' | 'android') => d.checks.filter((c) => c.platform === p && DEVICE_STEPS.every((s) => c.steps[s] === 'PASS'));
        const failedSteps = d.checks.flatMap((c) => DEVICE_STEPS.filter((s) => c.steps[s] === 'FAIL').map((s) => `${c.platform} ${c.device_model}: ${s}`));
        return [
          check(complete('ios').length > 0, `iOS: ${complete('ios').map((c) => `${c.device_model} (${c.os_version}, build ${c.app_build})`).join('; ')}`, 'no iOS device passed every step'),
          check(complete('android').length > 0, `Android: ${complete('android').map((c) => `${c.device_model} (${c.os_version}, build ${c.app_build})`).join('; ')}`, 'no Android device passed every step'),
          check(failedSteps.length === 0, 'no step failed on any device', `failed: ${failedSteps.join(', ')}`),
          ...notFuture(w, 'device-checks.json', ...d.checks.map((c) => c.tested_at)),
        ];
      }),
    ),
  );

  // 9 — cost actuals from a ≥30-day closed beta, inside the pilot budget; sustainability assessed
  {
    const budget = w.pilot.budgets.monthlyUsd.total;
    const checks = withEvidence(ev.costActuals, 'record cost actuals from a closed beta of at least 30 days (Phase 13 weekly cost reports)', (d) => {
      const days = (Date.parse(d.period_end) - Date.parse(d.period_start)) / DAY_MS;
      const monthly = days > 0 ? (d.total_cost_usd / days) * 30 : Infinity;
      const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(0.01, Math.abs(b) * 0.01);
      return [
        check(days >= 30, `closed beta ${d.period_start} → ${d.period_end} (${Math.round(days)} days)`, `the cost period is ${Math.round(days)} days — at least 30 are required`),
        check(
          near(d.cost_per_active_driver_usd, d.total_cost_usd / d.active_drivers) && near(d.cost_per_route_session_usd, d.total_cost_usd / d.route_sessions),
          `$${d.cost_per_active_driver_usd.toFixed(2)} per active driver (${d.active_drivers}), $${d.cost_per_route_session_usd.toFixed(3)} per route session (${d.route_sessions})`,
          'the per-driver / per-session costs do not follow from the totals',
        ),
        check(budget !== null && monthly <= budget, `≈ $${monthly.toFixed(0)}/month, inside the pilot budget ($${budget ?? '—'})`, `≈ $${Number.isFinite(monthly) ? monthly.toFixed(0) : '∞'}/month is over the pilot budget ($${budget ?? 'unset'})`),
        pass(`advertiser demand recorded: ${d.advertiser_demand.inquiries} inquiries, ${d.advertiser_demand.signed} signed`),
        ...refsExist(w, 'cost-actuals.json', [...d.source_reports.map((r) => ['source_reports', r] as [string, string]), ['advertiser_demand.evidence_ref', d.advertiser_demand.evidence_ref]]),
        ...notFuture(w, 'cost-actuals.json', d.period_end),
      ];
    });
    const fm = w.pilot.metrics.freeModelAssessment;
    checks.push(
      fm
        ? check(w.refExists(fm.evidenceRef), `free-model sustainability assessed ${fm.assessedAt}: ${fm.summary}`, `metrics.freeModelAssessment.evidenceRef "${fm.evidenceRef}" does not exist`)
        : needs('metrics.freeModelAssessment is null in the pilot config — assess sustainability from these actuals plus real advertiser demand (never assumed)'),
    );
    items.push(item(9, 'Cost actuals from a ≥30-day closed beta, inside the pilot budget', checks));
  }

  // 10 — advertiser inventory only after the nav + port pilot is stable (enforced by the stage)
  {
    const opened = ([['pilot', w.pilot.rollout], ['prod', w.prodRollout]] as const).filter(([, r]) => stageAtLeast(r.stage, 'FEATURE_EXPANSION'));
    items.push(
      item(
        10,
        'Advertiser inventory only after the nav + port pilot is stable',
        opened.length
          ? opened.map(([env, r]) => {
              const a = r.stageApprovals.FEATURE_EXPANSION;
              const p = r.stageApprovals.PILOT;
              return check(
                !!a && !!p && w.refExists(a.evidenceRef) && Date.parse(a.approvedAt) > Date.parse(p.approvedAt),
                `${env}: advertiser inventory opened with the FEATURE_EXPANSION approval (${a?.approvedAt}, ${a?.evidenceRef}), after the PILOT approval (${p?.approvedAt})`,
                `${env}: advertiser inventory is open without a FEATURE_EXPANSION approval backed by evidence and given after the pilot`,
              );
            })
          : [pass(`advertiser inventory stays closed: pilot ${w.pilot.rollout.stage}, prod ${w.prodRollout.stage} (it opens only at FEATURE_EXPANSION, which needs its own recorded approval)`)],
      ),
    );
  }

  // 11 — app-store compliance
  {
    const plistText = w.iosInfoPlist;
    const iosReason = plistText ? /<key>NSLocationWhenInUseUsageDescription<\/key>\s*<string>([^<]{20,})<\/string>/.exec(plistText)?.[1] ?? null : null;
    const android = w.androidManifest ?? '';
    const checks: GateCheck[] = [
      check(iosReason !== null, `iOS location purpose string present: "${iosReason}"`, 'apps/mobile/ios Info.plist has no NSLocationWhenInUseUsageDescription with a real explanation'),
      check(/android\.permission\.ACCESS_FINE_LOCATION/.test(android), 'Android declares fine location (its justification goes in the Play Console declaration)', 'AndroidManifest.xml does not declare ACCESS_FINE_LOCATION'),
      ...withEvidence(ev.appStore, 'publish a privacy policy covering GPS aggregation and contributed photos, record the location-permission justifications and the distracted-driving posture', (d) => [
        check(
          d.privacy_policy_covers.includes('GPS_AGGREGATION') && d.privacy_policy_covers.includes('CONTRIBUTED_PHOTOS'),
          `privacy policy ${d.privacy_policy_url} covers GPS aggregation and contributed photos`,
          'the privacy policy must cover GPS aggregation AND contributed photos',
        ),
        ...refsExist(w, 'app-store.json', [
          ['ios_location_justification_ref', d.ios_location_justification_ref],
          ['android_location_justification_ref', d.android_location_justification_ref],
          ['distracted_driving_posture_ref', d.distracted_driving_posture_ref],
        ]),
        ...notFuture(w, 'app-store.json', d.reviewed_at),
      ]),
    ];
    items.push(item(11, 'App-store compliance (location justifications, privacy policy, distracted-driving posture)', checks));
  }

  const counts: Record<GateStatus, number> = { PASS: 0, FAIL: 0, NEEDS_EVIDENCE: 0 };
  for (const i of items) counts[i.status] += 1;
  return {
    generated_at: w.now.toISOString(),
    config: 'pilot',
    versions: {
      corpus: corpusV,
      restrictions: w.restrictions.version,
      camera_registry: 'error' in w.cameras ? 'invalid' : w.cameras.version,
      terminal_directory: w.terminals.version,
      facilities: w.facilities.version,
      rollout: 'error' in w.rollout ? 'invalid' : `${w.rollout.files.coverage.version}+${w.rollout.files.pullbacks.version}+${w.rollout.files.cameraAudit.version}`,
    },
    stage: w.pilot.rollout.stage,
    items,
    passed: items.every((i) => i.status === 'PASS'),
    counts,
  };
}

const MARK: Record<GateStatus, string> = { PASS: '✓', FAIL: '✗', NEEDS_EVIDENCE: '?' };
const LABEL: Record<GateStatus, string> = { PASS: 'PASS', FAIL: 'FAIL', NEEDS_EVIDENCE: 'NEEDS EVIDENCE' };

/** The report as a person reads it. */
export function formatGate(r: GateReport): string {
  const lines = [
    `DrayVision go-live gate — ${r.generated_at}`,
    `pilot config · stage ${r.stage} · corpus ${r.versions.corpus} · restrictions ${r.versions.restrictions} · cameras ${r.versions.camera_registry}`,
    '',
  ];
  for (const i of r.items) {
    const head = `${String(i.n).padStart(2)}. ${i.title}`;
    lines.push(`${head} ${'.'.repeat(Math.max(2, 92 - head.length))} ${LABEL[i.status]}`);
    for (const c of i.checks) lines.push(`      ${MARK[c.status]} ${c.text}`);
  }
  const n = r.items.length;
  lines.push('');
  lines.push(
    r.passed
      ? `RESULT: ALL ${n} PASS — the go-live gate is met. Record it (rollout.stageApprovals.PILOT) with this report as evidence.`
      : `RESULT: NOT READY — ${r.counts.PASS} of ${n} pass (${r.counts.FAIL} fail, ${r.counts.NEEDS_EVIDENCE} need evidence). Turn-by-turn does not launch beyond covered closed-beta corridors.`,
  );
  return lines.join('\n');
}
