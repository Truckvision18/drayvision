import { z } from 'zod';
import { IdSchema, IsoDateTimeSchema, LineCoordinatesSchema, LngLatSchema } from './geo.js';
import { HazmatClassSchema } from './truck.js';

/**
 * Restriction records (Phase 5) — the verified road data the safety layer judges every route
 * against, independently of the routing engine.
 *
 * KNOWN GAP, stated plainly: no dataset here is complete. OpenStreetMap bridge-clearance and
 * truck-restriction coverage in particular is incomplete, and official inventories only list
 * the structures their owners report. ABSENCE OF A RESTRICTION RECORD IS NOT EVIDENCE THAT A
 * SEGMENT IS SAFE for a driver's truck. Every SafetyResult repeats this (`notice`).
 *
 * `value` units depend on `type`:
 *   LOW_CLEARANCE         metres of vertical clearance (required)
 *   UNKNOWN_CLEARANCE     null: a structure is known to be there, its clearance is not → REJECT
 *   WEIGHT_LIMIT          kilograms (required)
 *   UNKNOWN_WEIGHT_LIMIT  null: the structure is load-posted, the posted limit is not in our data → REJECT
 *   TRUCK_RESTRICTION     by `restriction`: MAX_LENGTH / MAX_WIDTH metres, MAX_AXLES count,
 *                         NO_TRUCKS / PARKWAY / CLOSED null
 *   HAZMAT_RESTRICTION    null (`hazmat_classes` lists banned classes; empty = all classes)
 *   ADVISORY              null: a known, non-critical issue the driver should hear about
 */
export const HazardTypeSchema = z.enum([
  'LOW_CLEARANCE',
  'UNKNOWN_CLEARANCE',
  'WEIGHT_LIMIT',
  'UNKNOWN_WEIGHT_LIMIT',
  'TRUCK_RESTRICTION',
  'HAZMAT_RESTRICTION',
  'ADVISORY',
]);
export type HazardType = z.infer<typeof HazardTypeSchema>;

export const TruckRestrictionKindSchema = z.enum(['NO_TRUCKS', 'PARKWAY', 'CLOSED', 'MAX_LENGTH', 'MAX_WIDTH', 'MAX_AXLES']);
export type TruckRestrictionKind = z.infer<typeof TruckRestrictionKindSchema>;

/** Sources in priority order: state DOT > municipal > reviewed driver report > OSM tags. */
export const RestrictionSourceKindSchema = z.enum(['STATE_DOT', 'MUNICIPAL', 'REVIEWED_DRIVER_REPORT', 'OSM']);
export type RestrictionSourceKind = z.infer<typeof RestrictionSourceKindSchema>;

/** How far we trust a record. A record below `safety.minConfidenceToClear` may reject a route but never clear one. */
export const ConfidenceLevelSchema = z.enum(['HIGH', 'MEDIUM', 'LOW']);
export type ConfidenceLevel = z.infer<typeof ConfidenceLevelSchema>;
export const CONFIDENCE_RANK: Record<ConfidenceLevel, number> = { LOW: 0, MEDIUM: 1, HIGH: 2 };

/**
 * Where a record came from. Every field is required: a record without provenance is not a
 * verified record, and the dataset loader refuses it.
 */
export const ProvenanceSchema = z.object({
  /** Stable id of the source, e.g. "fhwa-nbi-ny". */
  source_id: IdSchema,
  source_name: z.string().min(1),
  source_kind: RestrictionSourceKindSchema,
  /** Date the source says this fact is from (inspection, publication, extract or review date). */
  source_date: z.iso.date(),
  /** Release of the source dataset the record came from, e.g. "NBI 2025 delimited (NY25.txt)". */
  dataset_version: z.string().min(1),
  /** The record's id inside the source (structure number, OSM way id, report id…). */
  source_record_id: z.string().min(1),
  retrieved_at: IsoDateTimeSchema,
  url: z.url(),
  /** Key into the rights registry. */
  rights_id: z.string().min(1),
});
export type Provenance = z.infer<typeof ProvenanceSchema>;

export const StructureRefSchema = z.object({
  id: z.string().min(1),
  name: z.string().nullable().default(null),
  /** What the structure carries (NBI item 7). */
  carried: z.string().nullable().default(null),
  /** What passes under it (NBI item 6A / the highway under a low bridge). */
  crossed: z.string().nullable().default(null),
});

export const HazardSchema = z
  .object({
    id: IdSchema,
    type: HazardTypeSchema,
    /** Representative point (structure location). */
    location: LngLatSchema,
    /**
     * The restricted stretch of road, when known (e.g. an OSM way). A route must travel ALONG
     * it to be affected — crossing it at an intersection or passing over it on a bridge is not.
     * Without it, any route passing within `match_radius_m` of `location` is affected
     * (direction-agnostic, deliberately conservative).
     */
    geometry: LineCoordinatesSchema.min(2).optional(),
    /** Point-match radius; defaults to safety.hazardMatchRadiusM. Sources widen it for imprecise locations. */
    match_radius_m: z.number().positive().optional(),
    /** Informational: where the limit applies relative to the structure. */
    applies: z.enum(['UNDER', 'ON', 'ALONG']).default('ALONG'),
    value: z.number().positive().nullable(),
    restriction: TruckRestrictionKindSchema.nullable().default(null),
    hazmat_classes: z.array(HazmatClassSchema).default([]),
    description: z.string().min(1),
    structure: StructureRefSchema.nullable().default(null),
    provenance: ProvenanceSchema,
    confidence: ConfidenceLevelSchema,
    /** A retired record (structure replaced / restriction lifted) is kept for replay but never applied. */
    retired: z.boolean().default(false),
  })
  .superRefine((h, ctx) => {
    const need = (ok: boolean, message: string) => !ok && ctx.addIssue({ code: 'custom', message });
    switch (h.type) {
      case 'LOW_CLEARANCE':
      case 'WEIGHT_LIMIT':
        need(h.value !== null, `${h.type} needs value`);
        break;
      case 'UNKNOWN_CLEARANCE':
      case 'UNKNOWN_WEIGHT_LIMIT':
      case 'ADVISORY':
        need(h.value === null, `${h.type} must not carry a value`);
        break;
      case 'TRUCK_RESTRICTION':
        need(h.restriction !== null, 'TRUCK_RESTRICTION needs restriction');
        if (h.restriction === 'MAX_LENGTH' || h.restriction === 'MAX_WIDTH' || h.restriction === 'MAX_AXLES') need(h.value !== null, `${h.restriction} needs value`);
        break;
      case 'HAZMAT_RESTRICTION':
        break;
    }
    if (h.type !== 'TRUCK_RESTRICTION') need(h.restriction === null, 'restriction only applies to TRUCK_RESTRICTION');
  });
export type Hazard = z.output<typeof HazardSchema>;
export type HazardInput = z.input<typeof HazardSchema>;

/** What the safety layer concluded about one matched record for one truck. */
export const HazardVerdictSchema = z.enum(['CLEAR', 'WARNING', 'CRITICAL']);
export type HazardVerdict = z.infer<typeof HazardVerdictSchema>;

/** A restriction record matched on a route, judged for the route's truck. */
export const RouteHazardSchema = z.object({
  hazard: HazardSchema,
  distance_along_route_m: z.number().nonnegative(),
  verdict: HazardVerdictSchema,
  reason: z.string().min(1),
});
export type RouteHazard = z.infer<typeof RouteHazardSchema>;

/** Stated on every SafetyResult and in the docs. */
export const COVERAGE_NOTICE =
  'Restriction data is incomplete: absence of a restriction record is not evidence that a road is safe for your truck. Obey posted signs.';

// ---- Restriction datasets (data/restrictions) -----------------------------------------------

export const DatasetSourceSchema = z.object({
  source_id: IdSchema,
  source_name: z.string().min(1),
  source_kind: RestrictionSourceKindSchema,
  dataset_version: z.string().min(1),
  retrieved_at: IsoDateTimeSchema,
  url: z.url(),
  /** sha256 of the raw input file(s) the records were built from. */
  raw_sha256: z.array(z.string().regex(/^[0-9a-f]{64}$/)),
  records: z.number().int().nonnegative(),
  notes: z.array(z.string()).default([]),
});
export type DatasetSource = z.infer<typeof DatasetSourceSchema>;

/**
 * One immutable dataset version (data/restrictions/versions/<version>.json). Old versions are
 * kept so any past route decision can be replayed against the exact data that judged it.
 */
export const RestrictionDatasetSchema = z.object({
  version: z.string().min(1),
  created_at: IsoDateTimeSchema,
  region: z.string().min(1),
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  sources: z.array(DatasetSourceSchema),
  known_gaps: z.array(z.string().min(1)).min(1),
  records: z.array(HazardSchema),
});
export type RestrictionDataset = z.output<typeof RestrictionDatasetSchema>;

export const RestrictionManifestSchema = z.object({
  /** Version the API serves. */
  datasetVersion: z.string().min(1),
  description: z.string().optional(),
  versions: z.array(z.object({ version: z.string(), file: z.string(), created_at: IsoDateTimeSchema, sha256: z.string(), records: z.number().int() })).default([]),
});
export type RestrictionManifest = z.output<typeof RestrictionManifestSchema>;

/** GET /restrictions?bbox= — active restriction records in view (for the hazards map layer). */
export const RestrictionsResponseSchema = z.object({ restrictions: z.array(HazardSchema), dataset_version: z.string() });
