import { readFileSync } from 'node:fs';
import {
  CameraAuditFileSchema,
  CoverageFileSchema,
  PullbackFileSchema,
  stageAtLeast,
  TURN_BY_TURN,
  type CameraAuditFile,
  type CoverageEntry,
  type CoverageFile,
  type Guidance,
  type LineCoordinates,
  type PlanningOnlyReason,
  type Pullback,
  type PullbackFile,
  type RolloutStatus,
} from '@drayvision/shared';
import type { z } from 'zod';
import type { AppConfig } from '../../config/index.js';
import { fromRoot } from '../paths.js';
import { bboxesOverlap, bboxOf, inBBox, lineToLineM, lineTouchesRing, pointInRing, pointToLineM, samplesAlong, type BBox } from './geometry.js';

/**
 * Phase 14: where turn-by-turn may run (docs/GO_LIVE.md).
 *
 * Every route the API serves carries a guidance decision made here, at response time (never
 * cached): PLANNING_ONLY when a safety pull-back touches it, when it leaves the covered corridors
 * (closed beta) or launched regions (pilot onwards), or when the rollout files can't be read;
 * otherwise TURN_BY_TURN. Planning, previews and Know Before You Go work on every route.
 *
 * The three files in data/rollout are re-read every `rollout.reloadSeconds`, so a pull-back added
 * to the deployed checkout takes effect without a restart. A file that turns unreadable or invalid
 * while running makes EVERY route planning-only (and raises an alert) until it is fixed: a
 * pull-back list we can't read is not a promise that nothing is pulled back.
 */
export interface RolloutFiles {
  coverage: CoverageFile;
  pullbacks: PullbackFile;
  cameraAudit: CameraAuditFile;
}

/** What the files may refer to, from the data the API serves. */
export interface RolloutRefs {
  /** Case ids in the golden corpus (data/test-routes/corpus.json). */
  goldenCaseIds: ReadonlySet<string>;
  /** Source ids in the served restriction dataset (record provenance.source_id). */
  restrictionSourceIds: ReadonlySet<string>;
  /** Enabled traffic feed ids (config.traffic.feeds). */
  feedIds: ReadonlySet<string>;
}

/** A camera's rights evidence, as the registry holds it now. */
export interface EmbedEvidence {
  camera_id: string;
  source: string;
  rights_evidence: { authorized_by: string | null; terms_url: string | null; agreement_ref: string | null };
}

function readJson<T>(path: string, schema: z.ZodType<T>): T {
  const text = readFileSync(fromRoot(path), 'utf8');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`${path}: not valid JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error(`${path}: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`);
  return parsed.data;
}

/** Read and schema-check the three rollout files named in config. Throws, naming the file. */
export function readRolloutFiles(cfg: AppConfig['rollout']): RolloutFiles {
  return {
    coverage: readJson(cfg.coverageFile, CoverageFileSchema),
    pullbacks: readJson(cfg.pullbacksFile, PullbackFileSchema),
    cameraAudit: readJson(cfg.cameraAuditFile, CameraAuditFileSchema),
  };
}

const dupes = (ids: readonly string[]): string[] => [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];

/** Every reference the files make that the served data can't back, or []. */
export function rolloutProblems(files: RolloutFiles, refs: RolloutRefs): string[] {
  const problems: string[] = [];
  const entries = files.coverage.entries;
  for (const id of dupes(entries.map((e) => e.id))) problems.push(`coverage: duplicate id "${id}"`);
  for (const e of entries) {
    for (const g of e.golden_case_ids) if (!refs.goldenCaseIds.has(g)) problems.push(`coverage "${e.id}": golden case "${g}" is not in the golden corpus`);
    if (e.kind === 'REGION') {
      for (const f of e.dot_feed_ids) if (!refs.feedIds.has(f)) problems.push(`coverage "${e.id}": DOT feed "${f}" is not an enabled traffic feed`);
      for (const s of e.restriction_source_ids) {
        if (!refs.restrictionSourceIds.has(s)) problems.push(`coverage "${e.id}": restriction source "${s}" is not in the served restriction dataset`);
      }
    }
  }
  const pullbacks = files.pullbacks.pullbacks;
  for (const id of dupes(pullbacks.map((p) => p.id))) problems.push(`pullbacks: duplicate id "${id}"`);
  for (const p of pullbacks) {
    if (p.scope.kind === 'COVERAGE' && !entries.some((e) => e.id === (p.scope as { coverage_id: string }).coverage_id)) {
      problems.push(`pullback "${p.id}": coverage "${p.scope.coverage_id}" does not exist (a typo here would silently pull nothing back)`);
    }
    if (p.status === 'LIFTED' && Date.parse(p.lifted_at) < Date.parse(p.since)) problems.push(`pullback "${p.id}": lifted before it started`);
  }
  for (const id of dupes(files.cameraAudit.audits.map((a) => a.camera_id))) problems.push(`camera audit: duplicate camera "${id}"`);
  return problems;
}

interface PreparedArea {
  entry: CoverageEntry;
  bbox: BBox;
}

interface PreparedPullback {
  pullback: Pullback;
  /** null = no geometry (ALL, HAZMAT). */
  hits: (route: LineCoordinates, routeBox: BBox, hazmat: boolean) => boolean;
}

type State =
  | { ok: true; files: RolloutFiles; areas: PreparedArea[]; active: PreparedPullback[] }
  | { ok: false; problem: string };

const areaOf = (e: CoverageEntry): PreparedArea => ({ entry: e, bbox: e.kind === 'CORRIDOR' ? bboxOf(e.line, e.buffer_m) : bboxOf(e.ring) });

function areaHit(a: PreparedArea, route: LineCoordinates, routeBox: BBox): boolean {
  if (!bboxesOverlap(a.bbox, routeBox)) return false;
  return a.entry.kind === 'CORRIDOR' ? lineToLineM(route, a.entry.line, a.entry.buffer_m) <= a.entry.buffer_m : lineTouchesRing(route, a.entry.ring);
}

function preparePullback(p: Pullback, areas: readonly PreparedArea[]): PreparedPullback {
  const scope = p.scope;
  switch (scope.kind) {
    case 'ALL':
      return { pullback: p, hits: () => true };
    case 'HAZMAT':
      return { pullback: p, hits: (_r, _b, hazmat) => hazmat };
    case 'COVERAGE': {
      const area = areas.find((a) => a.entry.id === scope.coverage_id)!; // checked by rolloutProblems
      return { pullback: p, hits: (r, b) => areaHit(area, r, b) };
    }
    case 'CORRIDOR': {
      const box = bboxOf(scope.line, scope.buffer_m);
      return { pullback: p, hits: (r, b) => bboxesOverlap(box, b) && lineToLineM(r, scope.line, scope.buffer_m) <= scope.buffer_m };
    }
    case 'AREA': {
      const box = bboxOf(scope.ring);
      return { pullback: p, hits: (r, b) => bboxesOverlap(box, b) && lineTouchesRing(r, scope.ring) };
    }
  }
}

const scopeLabel = (p: Pullback): string => (p.scope.kind === 'COVERAGE' ? `COVERAGE ${p.scope.coverage_id}` : p.scope.kind);

export const GUIDANCE_MESSAGES: Record<Exclude<PlanningOnlyReason, 'NOT_CLEARED'>, string> & { OUTSIDE_COVERAGE_BETA: string } = {
  OUTSIDE_COVERAGE_BETA:
    'Turn-by-turn isn’t available on this route during the closed beta: it leaves the corridors we’ve verified. Use it to plan and preview, and follow the road signs.',
  OUTSIDE_COVERAGE: 'Turn-by-turn isn’t available on this route yet: it leaves the areas we’ve verified. Use it to plan and preview, and follow the road signs.',
  SAFETY_PULLBACK: 'Turn-by-turn is paused on part of this route while a safety report is checked. Use it to plan and preview, and follow the road signs.',
  ROLLOUT_DATA_INVALID: 'Turn-by-turn is paused: we can’t confirm where guidance is verified right now. Use this route to plan and preview only.',
};

export interface RolloutDeps {
  config: AppConfig;
  refs: RolloutRefs;
  now: () => Date;
  /** Reads the files (tests inject). Default: the paths in config.rollout. */
  read?: () => RolloutFiles;
  /** A reload found the files unreadable or invalid (every route is planning-only meanwhile). */
  onProblem?: (problem: string) => void;
}

export class RolloutService {
  private state: State;
  /** When the files were last read (set on first use, so the clock isn't read during boot). */
  private loadedAt: number | null = null;
  private readonly read: () => RolloutFiles;

  /** Throws when the files are invalid at boot: the API does not start on rollout data it can't read. */
  constructor(private readonly deps: RolloutDeps) {
    this.read = deps.read ?? (() => readRolloutFiles(deps.config.rollout));
    this.state = this.load();
    if (!this.state.ok) throw new Error(`Invalid rollout data (data/rollout): ${this.state.problem}`);
  }

  private get cfg(): AppConfig['rollout'] {
    return this.deps.config.rollout;
  }

  get stage(): AppConfig['rollout']['stage'] {
    return this.cfg.stage;
  }

  private load(): State {
    let files: RolloutFiles;
    try {
      files = this.read();
    } catch (e) {
      return { ok: false, problem: e instanceof Error ? e.message : String(e) };
    }
    const problems = rolloutProblems(files, this.deps.refs);
    if (problems.length > 0) return { ok: false, problem: problems.join('; ') };
    const areas = files.coverage.entries.map(areaOf);
    const active = files.pullbacks.pullbacks.filter((p) => p.status === 'ACTIVE').map((p) => preparePullback(p, areas));
    return { ok: true, files, areas, active };
  }

  /** The current state, re-read from disk once `reloadSeconds` have passed. */
  private current(): State {
    const t = this.deps.now().getTime();
    if (this.loadedAt === null) this.loadedAt = t;
    if (t - this.loadedAt >= this.cfg.reloadSeconds * 1000) {
      this.loadedAt = t;
      const next = this.load();
      if (!next.ok && (this.state.ok || this.state.problem !== next.problem)) this.deps.onProblem?.(next.problem);
      this.state = next;
    }
    return this.state;
  }

  /** Re-read the files now (ops / tests). */
  reload(): void {
    this.loadedAt = Number.NEGATIVE_INFINITY;
    this.current();
  }

  /**
   * May the app give turn-by-turn guidance on this route? Pull-backs first (they beat coverage),
   * then coverage: every point of the route, sampled at most `sampleSpacingM` apart, must lie in a
   * covered corridor (closed beta) or a covered corridor / launched region (pilot onwards).
   */
  guidanceFor(route: LineCoordinates, truck: { hazmat: { carrying: boolean } }): Guidance {
    const s = this.current();
    if (!s.ok) return planningOnly('ROLLOUT_DATA_INVALID', GUIDANCE_MESSAGES.ROLLOUT_DATA_INVALID, null);
    const routeBox = bboxOf(route);
    for (const p of s.active) {
      if (p.hits(route, routeBox, truck.hazmat.carrying)) return planningOnly('SAFETY_PULLBACK', GUIDANCE_MESSAGES.SAFETY_PULLBACK, p.pullback.id);
    }
    if (!this.cfg.requireCoverage) return TURN_BY_TURN;
    const outside = planningOnly('OUTSIDE_COVERAGE', this.cfg.stage === 'CLOSED_BETA' ? GUIDANCE_MESSAGES.OUTSIDE_COVERAGE_BETA : GUIDANCE_MESSAGES.OUTSIDE_COVERAGE, null);
    const usable = s.areas.filter((a) => (a.entry.kind === 'CORRIDOR' || stageAtLeast(this.cfg.stage, 'PILOT')) && bboxesOverlap(a.bbox, routeBox));
    if (usable.length === 0) return outside;
    for (const p of samplesAlong(route, this.cfg.sampleSpacingM)) {
      const covered = usable.some((a) => inBBox(p, a.bbox) && (a.entry.kind === 'CORRIDOR' ? pointToLineM(p, a.entry.line) <= a.entry.buffer_m : pointInRing(p, a.entry.ring)));
      if (!covered) return outside;
    }
    return TURN_BY_TURN;
  }

  /**
   * Cameras limited to audited authorized feeds: an AUTHORIZED_EMBED camera may be embedded only
   * while an audit entry matches its CURRENT rights evidence (any change voids the audit). Always
   * true where the audit isn't required (dev / test); never while the rollout files are invalid.
   */
  embedAudited(c: EmbedEvidence): boolean {
    if (!this.cfg.requireCameraAudit) return true;
    const s = this.current();
    if (!s.ok) return false;
    const a = s.files.cameraAudit.audits.find((x) => x.camera_id === c.camera_id);
    return (
      !!a &&
      a.source === c.source &&
      a.authorized_by === c.rights_evidence.authorized_by &&
      a.terms_url === c.rights_evidence.terms_url &&
      a.agreement_ref === c.rights_evidence.agreement_ref
    );
  }

  /** For /health. */
  status(advertiserInventory: boolean): RolloutStatus {
    const s = this.current();
    const files = s.ok ? s.files : null;
    return {
      stage: this.cfg.stage,
      coverage_required: this.cfg.requireCoverage,
      data: s.ok ? 'ok' : s.problem,
      coverage_version: files?.coverage.version ?? 'invalid',
      corridors: files?.coverage.entries.filter((e) => e.kind === 'CORRIDOR').length ?? 0,
      regions: files?.coverage.entries.filter((e) => e.kind === 'REGION').length ?? 0,
      pullbacks_version: files?.pullbacks.version ?? 'invalid',
      active_pullbacks: s.ok ? s.active.map((p) => ({ id: p.pullback.id, scope: scopeLabel(p.pullback), since: p.pullback.since })) : [],
      camera_audit_version: files?.cameraAudit.version ?? 'invalid',
      audited_cameras: files?.cameraAudit.audits.length ?? 0,
      advertiser_inventory: advertiserInventory,
    };
  }
}

function planningOnly(reason: Exclude<PlanningOnlyReason, 'NOT_CLEARED'>, message: string, ref: string | null): Guidance {
  return { mode: 'PLANNING_ONLY', reason, message, ref };
}
