import { z } from 'zod';
import { NavigationTargetSchema } from './facility.js';
import { IdSchema, IsoDateTimeSchema, LineCoordinatesSchema, LngLatSchema } from './geo.js';
import { COVERAGE_NOTICE, HazardTypeSchema, RouteHazardSchema } from './hazard.js';
import { RouteTollSchema } from './toll.js';
import { TrafficOnRouteSchema } from './traffic.js';
import { ProfileRefSchema } from './truck.js';
import { GuidanceSchema, NOT_CLEARED } from './rollout.js';

/** Engine-independent maneuver kinds; the Valhalla adapter maps its codes onto these. */
export const ManeuverTypeSchema = z.enum([
  'depart',
  'arrive',
  'continue',
  'slight-right',
  'right',
  'sharp-right',
  'uturn',
  'sharp-left',
  'left',
  'slight-left',
  'ramp',
  'exit-right',
  'exit-left',
  'keep-straight',
  'keep-right',
  'keep-left',
  'merge',
  'roundabout-enter',
  'roundabout-exit',
  'ferry',
  'other',
]);
export type ManeuverType = z.infer<typeof ManeuverTypeSchema>;

export const ManeuverSchema = z.object({
  /** Screen text, e.g. "Turn left onto Doremus Ave." */
  instruction: z.string(),
  /** Voice text before the maneuver, when the engine provides it. */
  verbal_instruction: z.string().nullable(),
  type: ManeuverTypeSchema,
  /** Road covered from this maneuver to the next. */
  distance_m: z.number().nonnegative(),
  duration_s: z.number().nonnegative(),
  location: LngLatSchema,
  street_names: z.array(z.string()),
  /** Indices into Route.geometry where this maneuver begins / ends (progress tracking). */
  begin_shape_index: z.number().int().nonnegative(),
  end_shape_index: z.number().int().nonnegative(),
  /** This segment (from this maneuver to the next) includes a toll road. */
  toll: z.boolean(),
  /** This segment is (or boards) a ferry. */
  ferry: z.boolean(),
});
export type Maneuver = z.infer<typeof ManeuverSchema>;

/**
 * What a routing engine adapter (Valhalla today) must return, before the API adds safety
 * validation and the route envelope. Any future engine adapter conforms to this.
 */
export const EngineRouteSchema = z.object({
  geometry: z.array(z.tuple([z.number(), z.number()])).min(2),
  maneuvers: z.array(ManeuverSchema).min(1),
  distance_m: z.number().nonnegative(),
  duration_s: z.number().nonnegative(),
  has_toll: z.boolean(),
  has_ferry: z.boolean(),
  /** OSM extract date of the graph that produced it. */
  graph_version: z.string().min(1),
});
export type EngineRoute = z.infer<typeof EngineRouteSchema>;

/**
 * Request a truck route. Exactly one destination form:
 *  - `destination_facility_id` → routed to the facility's PRIMARY TRUCK ENTRANCE (not its street address)
 *  - `destination_coords`      → a raw point
 * `truck_profile_id` must name a COMPLETE profile owned by the caller; the server uses its
 * current version and records it on the route.
 */
export const RouteRequestSchema = z
  .object({
    origin: LngLatSchema,
    destination_facility_id: IdSchema.optional(),
    destination_coords: LngLatSchema.optional(),
    truck_profile_id: IdSchema,
    departure_time: IsoDateTimeSchema,
    include_tolls: z.boolean().default(false),
    /**
     * Why the device is asking. A reroute is a NEW route: it is computed and safety-validated
     * exactly like an initial route — never an exception to the checks.
     */
    reason: z.enum(['initial', 'reroute']).default('initial'),
    /**
     * Traffic items (ids from /traffic) the route should go around, e.g. a severe crash ahead.
     * The server passes their locations to the engine as exclusions; the result is safety-
     * validated like any route and offered to the driver — never switched to silently.
     */
    avoid_traffic: z.array(IdSchema).max(10).default([]),
  })
  .strict()
  .refine((r) => (r.destination_facility_id === undefined) !== (r.destination_coords === undefined), {
    message: 'give exactly one of destination_facility_id or destination_coords',
  });
export type RouteRequest = z.input<typeof RouteRequestSchema>;

/**
 * Output of the Phase 5 safety layer for one route — exactly three outcomes:
 *  - PASS                no matched record affects this truck;
 *  - PASS_WITH_WARNINGS  known, non-critical issues, listed for the driver;
 *  - REJECT              any unresolved critical hazard: clearance unknown or below the truck,
 *                        weight limit exceeded or unknown on a posted structure, explicit truck
 *                        prohibition, banned hazmat class. A REJECTed route is never shown.
 */
export const SafetyStatusSchema = z.enum(['PASS', 'PASS_WITH_WARNINGS', 'REJECT']);
export type SafetyStatus = z.infer<typeof SafetyStatusSchema>;

/** One reason a route was rejected or warned about, with the record's source (for logs and drivers). */
export const SafetyFindingSchema = z.object({
  hazard_id: IdSchema,
  type: HazardTypeSchema,
  reason: z.string().min(1),
  source: z.object({ source_id: IdSchema, source_name: z.string(), source_date: z.string(), dataset_version: z.string(), source_record_id: z.string() }),
});
export type SafetyFinding = z.infer<typeof SafetyFindingSchema>;

export const SafetyResultSchema = z.object({
  status: SafetyStatusSchema,
  /** Key of the validation log entry — replay it with POST /safety/replay. */
  validation_id: IdSchema,
  /** Every record matched on the route, in route order, judged for this truck. */
  hazards: z.array(RouteHazardSchema),
  /** Critical findings (non-empty ⇔ REJECT). */
  violations: z.array(SafetyFindingSchema),
  /** Non-critical findings shown to the driver. */
  warnings: z.array(SafetyFindingSchema),
  /** Restriction dataset version that judged the route. */
  restrictions_version: z.string().min(1),
  /** The known-gap statement: absence of a record is not evidence of safety. */
  notice: z.string().default(COVERAGE_NOTICE),
  validated_at: IsoDateTimeSchema,
});
export type SafetyResult = z.infer<typeof SafetyResultSchema>;

/** Every dataset a route depends on, so any route can be reproduced and audited. */
export const DataVersionsSchema = ProfileRefSchema.extend({
  /** OSM extract date the routing graph was built from. */
  routing_graph: z.string().min(1),
  /** Graph region, e.g. "nynj-metro". */
  routing_region: z.string().min(1),
  /** Engine + version that computed the route, e.g. "valhalla 3.9.1". */
  routing_engine: z.string().min(1),
  restrictions: z.string().min(1),
  rights_registry: z.string().min(1),
});
export type DataVersions = z.infer<typeof DataVersionsSchema>;

export const RouteSchema = z.object({
  route_id: IdSchema,
  origin: LngLatSchema,
  destination: LngLatSchema,
  destination_facility_id: IdSchema.nullable(),
  /**
   * For a facility destination: what navigation targets — the verified truck entrance, or (said
   * plainly) the address point when no entrance is verified yet. Null for raw coordinates.
   */
  destination_target: NavigationTargetSchema.nullable().default(null),
  geometry: LineCoordinatesSchema.min(2),
  maneuvers: z.array(ManeuverSchema).min(1),
  distance_m: z.number().nonnegative(),
  duration_s: z.number().nonnegative(),
  has_toll: z.boolean(),
  has_ferry: z.boolean(),
  /** Position in the engine's answer: 0 = the engine's primary, 1.. = its alternates. */
  candidate_index: z.number().int().nonnegative(),
  departure_time: IsoDateTimeSchema,
  /** Toll estimate for this route: ESTIMATED (label it an estimate, with computed_at), UNAVAILABLE, or NOT_REQUESTED. */
  toll: RouteTollSchema,
  /** Live traffic items along this route when it was served (fresh feeds only). */
  traffic_on_route: z.array(TrafficOnRouteSchema).default([]),
  safety_result: SafetyResultSchema,
  /**
   * Phase 14: may the app give turn-by-turn guidance on this route? The server decides per route
   * from the rollout stage, the covered corridors / launched regions and active safety pull-backs.
   * A route without a decision is planning-only (absence never means "go").
   */
  guidance: GuidanceSchema.default(NOT_CLEARED),
  data_versions: DataVersionsSchema,
  computed_at: IsoDateTimeSchema,
});
export type Route = z.infer<typeof RouteSchema>;

/** A hazard that blocked a candidate, deduplicated across candidates, for the "no verified safe route" state. */
export const BlockingHazardSchema = z.object({
  hazard_id: IdSchema,
  type: HazardTypeSchema,
  description: z.string(),
  reason: z.string(),
  location: LngLatSchema,
  source_name: z.string(),
  source_date: z.string(),
  /** Candidates (engine order) this hazard blocked. */
  candidate_indexes: z.array(z.number().int().nonnegative()),
});
export type BlockingHazard = z.infer<typeof BlockingHazardSchema>;

export const RouteOutcomeSchema = z.enum(['ROUTES', 'NO_VERIFIED_SAFE_ROUTE']);
export type RouteOutcome = z.infer<typeof RouteOutcomeSchema>;

export const RouteResponseSchema = z
  .object({
    /**
     * ROUTES: at least one candidate passed. NO_VERIFIED_SAFE_ROUTE: every candidate the
     * engine proposed was rejected — nothing is offered, and the hazards say why.
     */
    outcome: RouteOutcomeSchema,
    /** Only PASS / PASS_WITH_WARNINGS routes, in engine order (best first). */
    routes: z.array(RouteSchema),
    /** Candidates the safety layer refused — never offered for navigation, so no geometry. */
    rejected: z.array(z.object({ route_id: IdSchema, candidate_index: z.number().int().nonnegative(), safety_result: SafetyResultSchema })),
    /** True when the engine's primary was rejected (an alternate was promoted, or nothing was safe). */
    primary_rejected: z.boolean(),
    /** Hazards that blocked candidates — populated whenever anything was rejected. */
    blocking_hazards: z.array(BlockingHazardSchema),
    /** Plain-language summary for the driver when nothing is offered. */
    message: z.string().nullable(),
    /** avoid_traffic ids that were current and passed to the engine (others had cleared / expired). */
    avoided_traffic: z.array(IdSchema).default([]),
  })
  .superRefine((r, ctx) => {
    if ((r.outcome === 'NO_VERIFIED_SAFE_ROUTE') !== (r.routes.length === 0)) {
      ctx.addIssue({ code: 'custom', message: 'outcome NO_VERIFIED_SAFE_ROUTE ⇔ no routes' });
    }
    if (r.routes.some((x) => x.safety_result.status === 'REJECT')) ctx.addIssue({ code: 'custom', message: 'a REJECTed route must never be offered' });
  });
export type RouteResponse = z.infer<typeof RouteResponseSchema>;

/** POST /safety/validate — re-check a geometry for a profile (e.g. a cached route). */
export const SafetyValidateRequestSchema = z
  .object({
    geometry: LineCoordinatesSchema.min(2),
    truck_profile_id: IdSchema,
  })
  .strict();
export type SafetyValidateRequest = z.infer<typeof SafetyValidateRequestSchema>;

export const SafetyValidateResponseSchema = z.object({
  safety_result: SafetyResultSchema,
  data_versions: DataVersionsSchema.omit({ routing_graph: true, routing_region: true, routing_engine: true }),
});
export type SafetyValidateResponse = z.infer<typeof SafetyValidateResponseSchema>;

/** Snapshot of the truck dimensions a validation judged (so a replay never depends on the live profile). */
export const ValidatedProfileSchema = ProfileRefSchema.extend({
  height_m: z.number().positive(),
  weight_kg: z.number().positive(),
  length_m: z.number().positive(),
  width_m: z.number().positive(),
  axle_count: z.number().int().positive(),
  hazmat: z.object({ carrying: z.boolean(), classes: z.array(z.number().int()) }),
});

/**
 * Every validation — pass or reject — is logged under its route_id with the dataset version
 * and the exact inputs, so a disputed route can be replayed against the data that judged it.
 */
export const SafetyValidationLogSchema = z.object({
  validation_id: IdSchema,
  route_id: IdSchema.nullable(),
  candidate_index: z.number().int().nonnegative().nullable(),
  account_id: IdSchema,
  reason: z.enum(['initial', 'reroute', 'revalidate']),
  validated_at: IsoDateTimeSchema,
  profile: ValidatedProfileSchema,
  geometry: LineCoordinatesSchema.min(2),
  restrictions_version: z.string().min(1),
  /** config.safety at validation time (margins, radii, confidence policy). */
  safety_config: z.record(z.string(), z.unknown()),
  result: SafetyResultSchema,
});
export type SafetyValidationLog = z.infer<typeof SafetyValidationLogSchema>;

export const SafetyReplayRequestSchema = z.object({ validation_id: IdSchema }).strict();
export const SafetyReplayResponseSchema = z.object({
  validation_id: IdSchema,
  route_id: IdSchema.nullable(),
  restrictions_version: z.string(),
  original: SafetyResultSchema,
  replayed: SafetyResultSchema,
  /** Same status, violations and warnings as the logged decision. */
  identical: z.boolean(),
});
export type SafetyReplayResponse = z.infer<typeof SafetyReplayResponseSchema>;
