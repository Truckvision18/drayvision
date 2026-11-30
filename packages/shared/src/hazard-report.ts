import { z } from 'zod';
import { IdSchema, IsoDateTimeSchema, LineCoordinatesSchema, LngLatSchema } from './geo.js';
import { HazardTypeSchema, TruckRestrictionKindSchema } from './hazard.js';
import { HazmatClassSchema } from './truck.js';

/**
 * Driver hazard reports (Phase 5) — INPUT, NOT TRUTH.
 *
 * A driver reports, from a parked state, a wrong clearance, a missing restriction or an unsafe
 * instruction. Reports enter a review queue and never change live validation by themselves:
 * only a reviewer can accept one, and only a new restriction dataset version built from the
 * accepted report (with provenance) changes what the safety layer checks. When that version
 * ships, the reporter is acknowledged in the app.
 *
 *   SUBMITTED → ACCEPTED (reviewer verified; waiting for the next dataset release) → SHIPPED
 *            ↘ REJECTED (reason shown to the reporter)
 */
export const HazardReportKindSchema = z.enum(['WRONG_CLEARANCE', 'MISSING_RESTRICTION', 'UNSAFE_INSTRUCTION']);
export type HazardReportKind = z.infer<typeof HazardReportKindSchema>;

export const HazardReportStatusSchema = z.enum(['SUBMITTED', 'ACCEPTED', 'REJECTED', 'SHIPPED']);
export type HazardReportStatus = z.infer<typeof HazardReportStatusSchema>;

export const HazardReportCreateSchema = z
  .object({
    kind: HazardReportKindSchema,
    location: LngLatSchema,
    /** The restriction record the report is about (WRONG_CLEARANCE on a known structure). */
    hazard_id: IdSchema.optional(),
    /** The route / maneuver the report is about (UNSAFE_INSTRUCTION). */
    route_id: IdSchema.optional(),
    maneuver_index: z.number().int().nonnegative().optional(),
    /** What the driver saw posted, if anything (metres). */
    observed_clearance_m: z.number().positive().max(20).optional(),
    observed_restriction: z.string().trim().min(1).max(200).optional(),
    note: z.string().trim().max(1000).default(''),
    /** Reports are filed only while parked: the device's motion gate must say so. */
    vehicle_state: z.literal('PARKED'),
  })
  .strict()
  .superRefine((r, ctx) => {
    if (r.kind === 'WRONG_CLEARANCE' && r.observed_clearance_m === undefined) {
      ctx.addIssue({ code: 'custom', path: ['observed_clearance_m'], message: 'say what clearance is posted' });
    }
    if (r.kind === 'MISSING_RESTRICTION' && !r.observed_restriction && r.observed_clearance_m === undefined) {
      ctx.addIssue({ code: 'custom', path: ['observed_restriction'], message: 'describe the restriction you saw' });
    }
    if (r.kind === 'UNSAFE_INSTRUCTION' && !r.route_id) ctx.addIssue({ code: 'custom', path: ['route_id'], message: 'which route gave the instruction' });
  });
export type HazardReportCreate = z.input<typeof HazardReportCreateSchema>;

/**
 * The verified record a reviewer adds when accepting a report. Provenance is filled in by the
 * server (source REVIEWED_DRIVER_REPORT, the report id, reviewer and date); a reviewed report
 * is never HIGH confidence — official data outranks it.
 */
export const ReviewedRecordSchema = z
  .object({
    type: HazardTypeSchema,
    location: LngLatSchema,
    geometry: LineCoordinatesSchema.min(2).optional(),
    value: z.number().positive().nullable().default(null),
    restriction: TruckRestrictionKindSchema.nullable().default(null),
    hazmat_classes: z.array(HazmatClassSchema).default([]),
    description: z.string().trim().min(3).max(300),
    confidence: z.enum(['MEDIUM', 'LOW']),
    /** How the reviewer verified it (site photo, agency confirmation, survey…). */
    evidence: z.string().trim().min(3).max(500),
  })
  .strict();
export type ReviewedRecord = z.output<typeof ReviewedRecordSchema>;

export const HazardReviewDecisionSchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('REJECT'), reviewer: z.string().trim().min(1).max(100), reason: z.string().trim().min(3).max(500) }).strict(),
  z
    .object({ decision: z.literal('ACCEPT'), reviewer: z.string().trim().min(1).max(100), reason: z.string().trim().min(3).max(500), record: ReviewedRecordSchema })
    .strict(),
]);
export type HazardReviewDecision = z.input<typeof HazardReviewDecisionSchema>;

export const HazardReportSchema = z.object({
  id: IdSchema,
  account_id: IdSchema,
  kind: HazardReportKindSchema,
  location: LngLatSchema,
  hazard_id: IdSchema.nullable(),
  route_id: IdSchema.nullable(),
  maneuver_index: z.number().int().nonnegative().nullable(),
  observed_clearance_m: z.number().positive().nullable(),
  observed_restriction: z.string().nullable(),
  note: z.string(),
  status: HazardReportStatusSchema,
  created_at: IsoDateTimeSchema,
  updated_at: IsoDateTimeSchema,
  review: z
    .object({
      decision: z.enum(['ACCEPT', 'REJECT']),
      reviewer: z.string(),
      reason: z.string(),
      decided_at: IsoDateTimeSchema,
      record: ReviewedRecordSchema.nullable(),
    })
    .nullable(),
  /** Set when a dataset version containing the accepted record is live. */
  shipped: z.object({ dataset_version: z.string(), shipped_at: IsoDateTimeSchema, record_ids: z.array(IdSchema) }).nullable(),
  /** Shown to the reporter in the app ("verified and shipped", or why it was rejected). */
  acknowledgement: z.string().nullable(),
});
export type HazardReport = z.infer<typeof HazardReportSchema>;

export const HazardReportListSchema = z.object({ reports: z.array(HazardReportSchema) });
