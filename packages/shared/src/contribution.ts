import { z } from 'zod';
import { TruckEntranceSchema } from './facility.js';
import { IdSchema, IsoDateTimeSchema, LngLatSchema } from './geo.js';

/**
 * Driver-contributed facility intelligence (Phase 10).
 *
 * Drivers add what they know about a facility, but only while parked: after they arrive, or
 * before a trip. There are three kinds of contribution:
 *  - PHOTO: a photo with fixed labels. A TRUCK_ENTRANCE photo carries a map pin and is worth the
 *    most. An ENTRANCE_MOVED_CLOSED photo flags the current entrance for review at once.
 *  - NOTE: a structured note (hours observed, check-in procedure, staging / wait) plus free text.
 *  - CONDITION: entrance blocked / construction / unusual wait. It expires on its own
 *    (contributions.conditionTtlSeconds, 72 h by default).
 *
 * Nothing is public on upload. Each photo is processed first: faces and licence plates are
 * blurred, EXIF capture time and location are read for validation and then stripped, and the
 * unblurred original is deleted unless a documented moderation need applies. Moderators, or
 * independent drivers for entrance pins, decide what becomes public.
 *
 * Contribution status:
 *   PENDING_MODERATION  → APPROVED | REJECTED (the reason is shown to the contributor)
 *   OPEN_FOR_VALIDATION → APPROVED (2 independent confirmations, or a moderator) | REJECTED
 *                       ↘ PENDING_MODERATION (a driver said "entrance wrong": a moderator decides)
 *   APPROVED            → NEEDS_REVIEW (driver dispute / operator flag) → APPROVED (upheld) | RETIRED
 *   LIVE (condition)    → EXPIRED (automatically) | REJECTED (moderator removed it)
 */

export const PhotoLabelSchema = z.enum([
  'TRUCK_ENTRANCE',
  'RECEIVING_OFFICE',
  'STAGING_AREA',
  'LOADING_DOCKS',
  'SECURITY_GATE',
  'NO_OVERNIGHT_PARKING',
  'PARKING_AVAILABLE',
  'ENTRANCE_MOVED_CLOSED',
  'OTHER',
]);
export type PhotoLabel = z.infer<typeof PhotoLabelSchema>;

/** What the app shows for each label (one source for app, API messages and moderation). */
export const PHOTO_LABEL_TEXT: Record<PhotoLabel, string> = {
  TRUCK_ENTRANCE: 'Truck entrance',
  RECEIVING_OFFICE: 'Receiving office',
  STAGING_AREA: 'Staging area',
  LOADING_DOCKS: 'Loading docks',
  SECURITY_GATE: 'Security gate',
  NO_OVERNIGHT_PARKING: 'No overnight parking',
  PARKING_AVAILABLE: 'Parking available',
  ENTRANCE_MOVED_CLOSED: 'Entrance moved / closed',
  OTHER: 'Other',
};

export const ContributionKindSchema = z.enum(['PHOTO', 'NOTE', 'CONDITION']);
export type ContributionKind = z.infer<typeof ContributionKindSchema>;

export const ContributionStatusSchema = z.enum([
  'PENDING_MODERATION',
  'OPEN_FOR_VALIDATION',
  'APPROVED',
  'NEEDS_REVIEW',
  'REJECTED',
  'RETIRED',
  'LIVE',
  'EXPIRED',
]);
export type ContributionStatus = z.infer<typeof ContributionStatusSchema>;

export const ConditionKindSchema = z.enum(['ENTRANCE_BLOCKED', 'CONSTRUCTION', 'UNUSUAL_WAIT']);
export type ConditionKind = z.infer<typeof ConditionKindSchema>;

export const CONDITION_KIND_TEXT: Record<ConditionKind, string> = {
  ENTRANCE_BLOCKED: 'Entrance blocked',
  CONSTRUCTION: 'Construction',
  UNUSUAL_WAIT: 'Unusual wait',
};

/** Contributions are made only while parked: the device's motion gate must say so. */
const parked = z.literal('PARKED');
const text = (max: number) => z.string().trim().min(1).max(max);

// ---- create payloads ------------------------------------------------------------------------

export const PhotoContributionCreateSchema = z
  .object({
    facility_id: IdSchema,
    labels: z
      .array(PhotoLabelSchema)
      .min(1)
      .max(4)
      .refine((l) => new Set(l).size === l.length, 'labels must be unique'),
    /** Where trucks enter, dropped on the map (TRUCK_ENTRANCE; the new spot for ENTRANCE_MOVED_CLOSED). */
    pin: LngLatSchema.nullable().default(null),
    /** The street the pinned entrance is on (required with a pin). */
    entrance_street: text(120).nullable().default(null),
    /** ENTRANCE_MOVED_CLOSED: which entrance moved or closed (default: the one navigation targets now). */
    entrance_id: IdSchema.nullable().default(null),
    /** Required with OTHER. */
    note: text(500).nullable().default(null),
    /** When the device says the photo was taken. EXIF capture time wins when present. */
    captured_at: IsoDateTimeSchema.nullable().default(null),
    /** JPEG or PNG, base64. The server checks the actual format and never trusts the declared type. */
    image_base64: z.string().min(16),
    /** Where the device was when the photo was taken: checked against no-photo zones, never stored. */
    taken_at: LngLatSchema.nullable().default(null),
    vehicle_state: parked,
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.labels.includes('TRUCK_ENTRANCE') && !c.pin) ctx.addIssue({ code: 'custom', path: ['pin'], message: 'drop a pin where trucks enter' });
    if (c.pin && !c.entrance_street) ctx.addIssue({ code: 'custom', path: ['entrance_street'], message: 'which street is the entrance on' });
    if (c.pin && !c.labels.includes('TRUCK_ENTRANCE') && !c.labels.includes('ENTRANCE_MOVED_CLOSED')) {
      ctx.addIssue({ code: 'custom', path: ['pin'], message: 'a pin marks a truck entrance: add the TRUCK_ENTRANCE label' });
    }
    if (c.labels.includes('OTHER') && !c.note) ctx.addIssue({ code: 'custom', path: ['note'], message: 'say what the photo shows' });
    if (c.entrance_id && !c.labels.includes('ENTRANCE_MOVED_CLOSED')) {
      ctx.addIssue({ code: 'custom', path: ['entrance_id'], message: 'entrance_id is only for ENTRANCE_MOVED_CLOSED reports' });
    }
  });
export type PhotoContributionCreate = z.input<typeof PhotoContributionCreateSchema>;

export const NoteContributionCreateSchema = z
  .object({
    facility_id: IdSchema,
    hours_observed: text(200).nullable().default(null),
    check_in_procedure: text(500).nullable().default(null),
    staging_wait: text(500).nullable().default(null),
    free_text: text(1000).nullable().default(null),
    /** When the driver saw this (a pre-trip note may describe an earlier visit). */
    observed_at: IsoDateTimeSchema.nullable().default(null),
    vehicle_state: parked,
  })
  .strict()
  .refine((n) => n.hours_observed || n.check_in_procedure || n.staging_wait || n.free_text, { message: 'add at least one observation' });
export type NoteContributionCreate = z.input<typeof NoteContributionCreateSchema>;

export const ConditionReportCreateSchema = z
  .object({
    kind: ConditionKindSchema,
    /** UNUSUAL_WAIT: roughly how long, in minutes. */
    wait_minutes: z.number().int().min(0).max(1440).nullable().default(null),
    /** Seen by moderators only; never shown to other drivers. */
    note: text(200).nullable().default(null),
    vehicle_state: parked,
  })
  .strict()
  .refine((c) => c.kind !== 'UNUSUAL_WAIT' || c.wait_minutes !== null, { path: ['wait_minutes'], message: 'roughly how long is the wait' });
export type ConditionReportCreate = z.input<typeof ConditionReportCreateSchema>;

// ---- validations ----------------------------------------------------------------------------

export const ValidationVerdictSchema = z.enum(['ENTRANCE_CORRECT', 'ENTRANCE_WRONG', 'PHOTO_OUTDATED']);
export type ValidationVerdict = z.infer<typeof ValidationVerdictSchema>;

export const VALIDATION_VERDICT_TEXT: Record<ValidationVerdict, string> = {
  ENTRANCE_CORRECT: 'Entrance correct',
  ENTRANCE_WRONG: 'Entrance wrong',
  PHOTO_OUTDATED: 'Photo outdated',
};

export const ValidationCreateSchema = z
  .object({
    verdict: ValidationVerdictSchema,
    note: text(300).nullable().default(null),
    vehicle_state: parked,
  })
  .strict();
export type ValidationCreate = z.input<typeof ValidationCreateSchema>;

export const ValidationTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('CONTRIBUTION'), id: IdSchema }),
  z.object({ kind: z.literal('ENTRANCE'), facility_id: IdSchema, entrance_id: IdSchema }),
]);
export type ValidationTarget = z.infer<typeof ValidationTargetSchema>;

export const ValidationSchema = z.object({
  id: IdSchema,
  account_id: IdSchema,
  target: ValidationTargetSchema,
  verdict: ValidationVerdictSchema,
  note: z.string().nullable(),
  created_at: IsoDateTimeSchema,
});
export type Validation = z.infer<typeof ValidationSchema>;

// ---- the contribution record ----------------------------------------------------------------

/** What processing learned from a photo. Raw EXIF location is never kept: only the checks. */
export const PhotoChecksSchema = z.object({
  /** Where the capture time came from: the photo's EXIF, else the device. */
  captured_at_source: z.enum(['EXIF', 'DEVICE', 'UPLOAD_TIME']),
  exif_gps_present: z.boolean(),
  /** Distance from the EXIF location to the pin (or the facility), when both exist. */
  exif_distance_m: z.number().nonnegative().nullable(),
  /** Problems a moderator should look at (never shown to other drivers). */
  flags: z.array(z.enum(['EXIF_FAR_FROM_PIN', 'EXIF_FAR_FROM_FACILITY', 'CAPTURE_TIME_IN_FUTURE', 'CAPTURE_OLD', 'NO_CAPTURE_TIME'])),
});
export type PhotoChecks = z.infer<typeof PhotoChecksSchema>;

export const RedactionSummarySchema = z.object({
  detector: z.string().min(1),
  faces: z.number().int().nonnegative(),
  plates: z.number().int().nonnegative(),
  processed_at: IsoDateTimeSchema,
});

export const PhotoDetailsSchema = z.object({
  labels: z.array(PhotoLabelSchema).min(1),
  pin: LngLatSchema.nullable(),
  entrance_street: z.string().nullable(),
  /** ENTRANCE_MOVED_CLOSED: the entrance it reports. */
  reported_entrance_id: IdSchema.nullable(),
  note: z.string().nullable(),
  /** Our API path for the blurred, metadata-free public copy. */
  image_path: z.string().startsWith('/contributions/'),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  checks: PhotoChecksSchema,
  redaction: RedactionSummarySchema,
  /** The unblurred original: deleted after processing unless a documented moderation need keeps it (with a deletion date). */
  original: z.object({ retained: z.boolean(), delete_by: IsoDateTimeSchema.nullable(), deleted_at: IsoDateTimeSchema.nullable() }),
  /** The facility entrance this photo's pin became (once verified). */
  entrance_id: IdSchema.nullable(),
});
export type PhotoDetails = z.infer<typeof PhotoDetailsSchema>;

export const NoteDetailsSchema = z.object({
  hours_observed: z.string().nullable(),
  check_in_procedure: z.string().nullable(),
  staging_wait: z.string().nullable(),
  free_text: z.string().nullable(),
});
export type NoteDetails = z.infer<typeof NoteDetailsSchema>;

export const ConditionDetailsSchema = z.object({
  kind: ConditionKindSchema,
  wait_minutes: z.number().int().nonnegative().nullable(),
  note: z.string().nullable(),
  expires_at: IsoDateTimeSchema,
});
export type ConditionDetails = z.infer<typeof ConditionDetailsSchema>;

export const ModerationRecordSchema = z.object({
  decision: z.enum(['APPROVE', 'REJECT', 'EDIT_LABELS', 'UPHOLD', 'RETIRE']),
  moderator: z.string().min(1),
  reason: z.string().min(1),
  decided_at: IsoDateTimeSchema,
});
export type ModerationRecord = z.infer<typeof ModerationRecordSchema>;

export const ContributionSchema = z.object({
  id: IdSchema,
  account_id: IdSchema,
  facility_id: IdSchema,
  kind: ContributionKindSchema,
  status: ContributionStatusSchema,
  /** When the thing was seen: photo capture time, note observation time, condition report time. */
  captured_at: IsoDateTimeSchema,
  /** Last time a driver or moderator confirmed it (null = never). Shown with every contribution. */
  last_confirmed_at: IsoDateTimeSchema.nullable(),
  /** How it became public. */
  verified_via: z.enum(['MODERATOR', 'DRIVER_CONFIRMATIONS']).nullable(),
  photo: PhotoDetailsSchema.nullable(),
  note: NoteDetailsSchema.nullable(),
  condition: ConditionDetailsSchema.nullable(),
  /** Independent confirmations / disputes so far. */
  confirmations: z.number().int().nonnegative(),
  disputes: z.number().int().nonnegative(),
  /** Why it is in NEEDS_REVIEW (or back in moderation). */
  dispute_reason: z.enum(['ENTRANCE_WRONG', 'PHOTO_OUTDATED']).nullable(),
  moderation: z.array(ModerationRecordSchema),
  /** Shown to the contributor (e.g. why it was rejected). */
  feedback: z.string().nullable(),
  /** Confirmations count from here: a decayed entrance re-opens for a fresh round. */
  round_started_at: IsoDateTimeSchema,
  created_at: IsoDateTimeSchema,
  updated_at: IsoDateTimeSchema,
});
export type Contribution = z.infer<typeof ContributionSchema>;

/** What another driver may see of a contribution (validation queue, verified photos): no account, no checks. */
export const PublicContributionSchema = z.object({
  id: IdSchema,
  facility_id: IdSchema,
  kind: ContributionKindSchema,
  status: ContributionStatusSchema,
  labels: z.array(PhotoLabelSchema),
  image_path: z.string().nullable(),
  pin: LngLatSchema.nullable(),
  entrance_street: z.string().nullable(),
  captured_at: IsoDateTimeSchema,
  last_confirmed_at: IsoDateTimeSchema.nullable(),
  confirmations: z.number().int().nonnegative(),
});
export type PublicContribution = z.infer<typeof PublicContributionSchema>;

export const ContributionListSchema = z.object({ contributions: z.array(ContributionSchema) });

/** Reply to confirming / disputing a facility entrance directly. */
export const EntranceValidationResultSchema = z.object({
  validation: ValidationSchema,
  entrance: z.object({ id: IdSchema, street: z.string(), under_review: z.boolean() }).nullable(),
});
export type EntranceValidationResult = z.infer<typeof EntranceValidationResultSchema>;
export const PublicContributionListSchema = z.object({ contributions: z.array(PublicContributionSchema), message: z.string().nullable() });

// ---- contributors ---------------------------------------------------------------------------

/**
 * NEW accounts' contributions go to moderators only, and their confirmations don't count. A
 * moderator approving one of their contributions (or the account) makes them ESTABLISHED, which
 * opens the validation path. SUSPENDED accounts can't contribute.
 */
export const ContributorStateSchema = z.enum(['NEW', 'ESTABLISHED', 'SUSPENDED']);
export type ContributorState = z.infer<typeof ContributorStateSchema>;

export const ContributorSchema = z.object({
  account_id: IdSchema,
  state: ContributorStateSchema,
  changed_by: z.string().nullable(),
  changed_at: IsoDateTimeSchema.nullable(),
  reason: z.string().nullable(),
});
export type Contributor = z.infer<typeof ContributorSchema>;

/** `GET /contributor/me`. */
export const ContributorStatusSchema = z.object({
  contributor: ContributorSchema,
  /** False until the contributor licence is in place (rights registry): nothing can be sent. */
  contributions_enabled: z.boolean(),
  /** False until a face / plate detector is configured: photos are refused, notes and conditions still work. */
  photos_enabled: z.boolean(),
});
export type ContributorStatus = z.infer<typeof ContributorStatusSchema>;

// ---- moderation -----------------------------------------------------------------------------

const moderator = text(100);
const reason = z.string().trim().min(3).max(500);

export const ModerationDecisionSchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('APPROVE'), moderator, reason, labels: z.array(PhotoLabelSchema).min(1).max(4).optional() }).strict(),
  z.object({ decision: z.literal('REJECT'), moderator, reason }).strict(),
  z.object({ decision: z.literal('EDIT_LABELS'), moderator, reason, labels: z.array(PhotoLabelSchema).min(1).max(4) }).strict(),
  /** NEEDS_REVIEW: the contribution stands; the dispute is dismissed. */
  z.object({ decision: z.literal('UPHOLD'), moderator, reason }).strict(),
  /** Withdraw an approved contribution (and its entrance). */
  z.object({ decision: z.literal('RETIRE'), moderator, reason }).strict(),
]);
export type ModerationDecision = z.input<typeof ModerationDecisionSchema>;

/** A disputed entrance: keep it (dispute dismissed) or retire it (it moved / closed / was wrong). */
export const EntranceDecisionSchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('UPHOLD'), moderator, reason }).strict(),
  z.object({ decision: z.literal('RETIRE'), moderator, reason }).strict(),
]);
export type EntranceDecision = z.input<typeof EntranceDecisionSchema>;

export const ContributorDecisionSchema = z
  .object({ state: ContributorStateSchema, moderator, reason })
  .strict();

// ---- facility operator disputes -------------------------------------------------------------

/**
 * A facility operator asks us to take something down or correct it. A flag is NOT an automatic
 * takedown: a reviewer decides, and the decision is logged.
 */
export const OperatorFlagCreateSchema = z
  .object({
    organization: text(200),
    contact: text(200),
    /** What it is about: one contribution, or the facility's information in general. */
    contribution_id: IdSchema.nullable().default(null),
    reason: z.enum(['PRIVACY', 'SECURITY', 'INACCURATE', 'OTHER']),
    details: z.string().trim().min(10).max(2000),
  })
  .strict();
export type OperatorFlagCreate = z.input<typeof OperatorFlagCreateSchema>;

export const OperatorFlagSchema = z.object({
  id: IdSchema,
  facility_id: IdSchema,
  organization: z.string(),
  contact: z.string(),
  contribution_id: IdSchema.nullable(),
  reason: OperatorFlagCreateSchema.shape.reason,
  details: z.string(),
  status: z.enum(['OPEN', 'UPHELD', 'DISMISSED']),
  decision: z.object({ moderator: z.string(), reason: z.string(), decided_at: IsoDateTimeSchema }).nullable(),
  created_at: IsoDateTimeSchema,
});
export type OperatorFlag = z.infer<typeof OperatorFlagSchema>;

export const OperatorFlagDecisionSchema = z
  .object({ decision: z.enum(['UPHOLD', 'DISMISS']), moderator, reason })
  .strict();

// ---- audit log ------------------------------------------------------------------------------

export const ModerationLogEntrySchema = z.object({
  id: IdSchema,
  at: IsoDateTimeSchema,
  actor: z.string().min(1),
  action: z.string().min(1),
  subject: z.object({ kind: z.enum(['CONTRIBUTION', 'ENTRANCE', 'OPERATOR_FLAG', 'CONTRIBUTOR', 'ORIGINAL']), id: z.string().min(1) }),
  facility_id: IdSchema.nullable(),
  reason: z.string(),
});
export type ModerationLogEntry = z.infer<typeof ModerationLogEntrySchema>;

// ---- ops responses --------------------------------------------------------------------------

/** One item in the moderation queue, most urgent first. */
export const QueueItemSchema = z.object({
  priority: z.enum(['ENTRANCE_DISPUTE', 'DISPUTED', 'NEW_CONTRIBUTION', 'OPEN_FOR_VALIDATION', 'OPERATOR_FLAG']),
  waiting_s: z.number().int().nonnegative(),
  /** Waiting longer than contributions.moderationSlaHours. */
  overdue: z.boolean(),
  facility_id: IdSchema,
  contribution: ContributionSchema.nullable(),
  entrance: TruckEntranceSchema.nullable(),
  operator_flag: OperatorFlagSchema.nullable(),
});
export type QueueItem = z.infer<typeof QueueItemSchema>;

/** GET /moderation/queue */
export const ModerationQueueSchema = z.object({ items: z.array(QueueItemSchema), overdue: z.number().int().nonnegative(), sla_hours: z.number().positive() });
export type ModerationQueue = z.infer<typeof ModerationQueueSchema>;

/** GET /moderation/log */
export const ModerationLogSchema = z.object({ entries: z.array(ModerationLogEntrySchema) });

/** GET /moderation/operator-flags */
export const OperatorFlagListSchema = z.object({ flags: z.array(OperatorFlagSchema) });

/** POST /facilities/:id/operator-flags — what the operator gets back. */
export const OperatorFlagReceiptSchema = z.object({ id: IdSchema, status: z.literal('OPEN'), message: z.string().min(1) });

/** POST /moderation/maintenance (and the worker's hourly run). */
export const MaintenanceReportSchema = z.object({
  ran_at: IsoDateTimeSchema,
  decayed_entrances: z.array(z.object({ facility_id: IdSchema, entrance_id: IdSchema, last_confirmed_at: IsoDateTimeSchema.nullable() })),
  originals_deleted: z.array(z.object({ contribution_id: IdSchema, delete_by: IsoDateTimeSchema.nullable() })),
});
export type MaintenanceReport = z.infer<typeof MaintenanceReportSchema>;

// ---- where photos are not allowed -----------------------------------------------------------

/**
 * Places where photography is prohibited (military installations, secure terminal areas …).
 * Each entry names its source. The upload flow refuses and explains why.
 */
export const NoPhotoZoneSchema = z.object({
  id: IdSchema,
  name: z.string().min(1),
  /** Shown to the driver. */
  reason: z.string().min(1),
  center: LngLatSchema,
  radius_m: z.number().positive().max(20_000),
  source: z.string().min(1),
  source_url: z.string().url().nullable(),
  verified_at: IsoDateTimeSchema,
});
export type NoPhotoZone = z.infer<typeof NoPhotoZoneSchema>;

export const PhotoPolicySchema = z.object({
  allowed: z.boolean(),
  zone: NoPhotoZoneSchema.pick({ id: true, name: true, reason: true, source: true }).nullable(),
  /** Why not (or a reminder of where photos are welcome). */
  message: z.string().min(1),
});
export type PhotoPolicy = z.infer<typeof PhotoPolicySchema>;

/** What a driver sees before taking a photo: public roads only. */
export const PHOTO_REMINDER = 'Take photos from public roads while parked. Never photograph inside a secure terminal area, people, or other drivers’ plates — we blur faces and plates, but please avoid them.';
