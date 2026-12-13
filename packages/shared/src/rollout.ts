import { z } from 'zod';
import { IdSchema, IsoDateTimeSchema, LineCoordinatesSchema } from './geo.js';

/**
 * Phase 14: limited launch.
 *
 * DrayVision does not launch turn-by-turn because the code is finished. The server decides, per
 * route, whether turn-by-turn guidance is allowed (`Route.guidance`), from three versioned files
 * in data/rollout and the rollout stage in its config. The app only ever starts guidance on a
 * route the server cleared for it.
 *
 *  - CLOSED_BETA        invited NY/NJ port drivers. Planning, Know Before You Go and previews
 *                       everywhere; turn-by-turn only inside covered CORRIDORs (golden-corpus
 *                       covered). No advertiser inventory.
 *  - PILOT              NY/NJ public (needs the go-live gate passed). Turn-by-turn inside covered
 *                       corridors and launched REGIONs. Cameras: audited authorized feeds only.
 *  - FEATURE_EXPANSION  advertiser inventory opens (needs the nav + port pilot judged stable).
 *  - NATIONAL           one state at a time: each REGION needs its own DOT feed, restriction
 *                       dataset source and golden-corpus cases. A state does not launch because
 *                       the map tiles cover it.
 *
 * Pull-back rule: a state, corridor or feature that produces a critical safety miss in production
 * goes back to planning-only (data/rollout/pullbacks.json) until the miss is explained, the
 * dataset / corpus is fixed, and the gate items it touches are re-passed.
 */
export const ROLLOUT_STAGES = ['CLOSED_BETA', 'PILOT', 'FEATURE_EXPANSION', 'NATIONAL'] as const;
export const RolloutStageSchema = z.enum(ROLLOUT_STAGES);
export type RolloutStage = z.infer<typeof RolloutStageSchema>;

/** True when `stage` is `min` or later. */
export function stageAtLeast(stage: RolloutStage, min: RolloutStage): boolean {
  return ROLLOUT_STAGES.indexOf(stage) >= ROLLOUT_STAGES.indexOf(min);
}

/** Why a route is planning-only. */
export const PlanningOnlyReasonSchema = z.enum([
  /** It leaves the corridors / regions turn-by-turn has been verified for. */
  'OUTSIDE_COVERAGE',
  /** It touches a corridor, region or feature pulled back after a safety miss. */
  'SAFETY_PULLBACK',
  /** The server could not read its coverage or pull-back list: nothing is cleared. */
  'ROLLOUT_DATA_INVALID',
  /** No guidance decision came with the route (an old cache, an old server): never guidance. */
  'NOT_CLEARED',
]);
export type PlanningOnlyReason = z.infer<typeof PlanningOnlyReasonSchema>;

export const GuidanceSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('TURN_BY_TURN') }),
  z.object({
    mode: z.literal('PLANNING_ONLY'),
    reason: PlanningOnlyReasonSchema,
    /** Plain words for the driver: what they can still do with the route. */
    message: z.string().min(1),
    /** The pull-back id (SAFETY_PULLBACK) or null. */
    ref: z.string().min(1).nullable(),
  }),
]);
export type Guidance = z.infer<typeof GuidanceSchema>;

export const TURN_BY_TURN: Guidance = { mode: 'TURN_BY_TURN' };

/** A route without a guidance decision is planning-only. Absence never means "go". */
export const NOT_CLEARED: Guidance = {
  mode: 'PLANNING_ONLY',
  reason: 'NOT_CLEARED',
  message: 'Turn-by-turn wasn’t confirmed for this route. Use it to plan, then plan it again for guidance.',
  ref: null,
};

export const allowsTurnByTurn = (g: Guidance): boolean => g.mode === 'TURN_BY_TURN';

const DateSchema = z.iso.date();

/** A closed ring: [lng, lat] positions, first = last, at least a triangle. */
export const RingSchema = LineCoordinatesSchema.min(4).refine((r) => r[0]![0] === r[r.length - 1]![0] && r[0]![1] === r[r.length - 1]![1], {
  message: 'a ring must end where it starts',
});

/**
 * A covered corridor: turn-by-turn may run along it (closed beta onwards). The golden corpus must
 * cover it: every referenced case must exist in data/test-routes/corpus.json and pass.
 */
export const CoveredCorridorSchema = z
  .object({
    kind: z.literal('CORRIDOR'),
    id: IdSchema,
    name: z.string().min(1),
    /** The corridor's centreline; a route is inside while every sampled point is within `buffer_m`. */
    line: LineCoordinatesSchema.min(2),
    buffer_m: z.number().positive().max(2000),
    golden_case_ids: z.array(IdSchema).min(1),
    reviewed_by: z.string().min(1),
    reviewed_at: DateSchema,
    /** Where the route-safety review of this corridor is written up. */
    evidence_ref: z.string().min(1),
  })
  .strict();

/**
 * A launched region (the pilot region, later one state at a time): turn-by-turn from the PILOT
 * stage. It needs its own DOT traffic feed, restriction dataset source and golden-corpus cases.
 */
export const LaunchedRegionSchema = z
  .object({
    kind: z.literal('REGION'),
    id: IdSchema,
    name: z.string().min(1),
    ring: RingSchema,
    /** Traffic feed ids (config.traffic.feeds) for this region's DOT adapter(s). */
    dot_feed_ids: z.array(IdSchema).min(1),
    /** Restriction dataset source ids (record provenance.source_id) covering this region. */
    restriction_source_ids: z.array(IdSchema).min(1),
    /** The region's golden-corpus extension. */
    golden_case_ids: z.array(IdSchema).min(1),
    reviewed_by: z.string().min(1),
    reviewed_at: DateSchema,
    evidence_ref: z.string().min(1),
  })
  .strict();

export const CoverageEntrySchema = z.discriminatedUnion('kind', [CoveredCorridorSchema, LaunchedRegionSchema]);
export type CoverageEntry = z.infer<typeof CoverageEntrySchema>;

/** data/rollout/coverage.json */
export const CoverageFileSchema = z
  .object({
    version: z.string().min(1),
    entries: z.array(CoverageEntrySchema),
  })
  .strict();
export type CoverageFile = z.infer<typeof CoverageFileSchema>;

/** What a pull-back covers. */
export const PullbackScopeSchema = z.discriminatedUnion('kind', [
  /** Turn-by-turn itself: every route is planning-only. */
  z.object({ kind: z.literal('ALL') }).strict(),
  /** One coverage entry (a corridor, the pilot region, a state). */
  z.object({ kind: z.literal('COVERAGE'), coverage_id: IdSchema }).strict(),
  /** Any route that comes within `buffer_m` of this line. */
  z.object({ kind: z.literal('CORRIDOR'), line: LineCoordinatesSchema.min(2), buffer_m: z.number().positive().max(5000) }).strict(),
  /** Any route that enters this area. */
  z.object({ kind: z.literal('AREA'), ring: RingSchema }).strict(),
  /** A feature: routes for trucks carrying hazardous materials. */
  z.object({ kind: z.literal('HAZMAT') }).strict(),
]);
export type PullbackScope = z.infer<typeof PullbackScopeSchema>;

const pullbackBase = {
  id: IdSchema,
  scope: PullbackScopeSchema,
  /** The critical miss, in plain words. */
  what_happened: z.string().min(1),
  /** Incident / report reference (e.g. the validation id of the missed route, a ticket). */
  incident_ref: z.string().min(1),
  since: IsoDateTimeSchema,
  recorded_by: z.string().min(1),
};

export const PullbackSchema = z.discriminatedUnion('status', [
  z.object({ ...pullbackBase, status: z.literal('ACTIVE') }).strict(),
  /** Lifted only with the three things the pull-back rule asks for. */
  z
    .object({
      ...pullbackBase,
      status: z.literal('LIFTED'),
      lifted_at: IsoDateTimeSchema,
      /** Why the miss happened. */
      explanation: z.string().min(1),
      /** The dataset / corpus fix (commit, dataset version, new golden case ids). */
      fix_ref: z.string().min(1),
      /** Go-live checklist items (1–11) the miss touched, every one re-passed. */
      gate_items_repassed: z.array(z.number().int().min(1).max(11)).min(1),
      /** The `npm run gate -- --json` report that re-passed them. */
      gate_report_ref: z.string().min(1),
    })
    .strict(),
]);
export type Pullback = z.infer<typeof PullbackSchema>;

/** data/rollout/pullbacks.json */
export const PullbackFileSchema = z
  .object({
    version: z.string().min(1),
    pullbacks: z.array(PullbackSchema),
  })
  .strict();
export type PullbackFile = z.infer<typeof PullbackFileSchema>;

/**
 * One audited camera (data/rollout/camera-audit.json). From the closed beta on, an
 * AUTHORIZED_EMBED camera is embedded only while an audit entry matches its current rights
 * evidence; otherwise it is link-only (or not shown, without an official page to link to).
 */
export const CameraAuditEntrySchema = z
  .object({
    camera_id: z.string().min(1),
    source: z.string().min(1),
    /** The rights evidence as audited — any later change to it voids the audit. */
    authorized_by: z.string().min(1),
    terms_url: z.string().url().nullable(),
    agreement_ref: z.string().min(1).nullable(),
    audited_by: z.string().min(1),
    audited_at: DateSchema,
    /** Where the written authorization was checked (file, email reference, page snapshot). */
    evidence_ref: z.string().min(1),
  })
  .strict();
export type CameraAuditEntry = z.infer<typeof CameraAuditEntrySchema>;

export const CameraAuditFileSchema = z
  .object({
    version: z.string().min(1),
    audits: z.array(CameraAuditEntrySchema),
  })
  .strict();
export type CameraAuditFile = z.infer<typeof CameraAuditFileSchema>;

/** What /health says about the rollout. */
export const RolloutStatusSchema = z.object({
  stage: RolloutStageSchema,
  /** false only in dev / test: turn-by-turn everywhere. */
  coverage_required: z.boolean(),
  /** "ok", or why every route is planning-only right now. */
  data: z.union([z.literal('ok'), z.string().min(1)]),
  coverage_version: z.string(),
  corridors: z.number().int().nonnegative(),
  regions: z.number().int().nonnegative(),
  pullbacks_version: z.string(),
  active_pullbacks: z.array(z.object({ id: IdSchema, scope: z.string(), since: IsoDateTimeSchema })),
  camera_audit_version: z.string(),
  audited_cameras: z.number().int().nonnegative(),
  /** Advertiser inventory is open (FEATURE_EXPANSION on, and its rights allow it). */
  advertiser_inventory: z.boolean(),
});
export type RolloutStatus = z.infer<typeof RolloutStatusSchema>;
