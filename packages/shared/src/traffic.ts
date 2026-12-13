import { z } from 'zod';
import { IdSchema, IsoDateTimeSchema, LineCoordinatesSchema, LngLatSchema } from './geo.js';
import { GuidanceSchema } from './rollout.js';

/**
 * Live traffic, incidents, roadwork and alerts (Phase 7). Distinct from Hazard: these are
 * transient events from state 511 / DOT feeds; hazards are structural restrictions.
 *
 * Every item carries its SOURCE TIMESTAMP (`published_at`: when the agency published or last
 * updated it) and must be shown with it — 511NY's Developer Access Agreement requires the
 * published / last-updated time wherever the data is presented, and an undated incident would
 * look current when it may not be. Items from a feed that stopped updating expire out of every
 * response; they are never presented as current.
 */
export const TrafficItemTypeSchema = z.enum(['INCIDENT', 'CLOSURE', 'ROADWORK', 'ALERT']);
export type TrafficItemType = z.infer<typeof TrafficItemTypeSchema>;

/** UNKNOWN when the source gives none — we don't invent severity. */
export const TrafficSeveritySchema = z.enum(['MINOR', 'MODERATE', 'MAJOR', 'UNKNOWN']);
export type TrafficSeverity = z.infer<typeof TrafficSeveritySchema>;

export const TrafficSourceRefSchema = z.object({
  /** Feed id from config, e.g. "ny511". */
  feed_id: IdSchema,
  /** Shown with the item, e.g. "powered by 511NY". */
  attribution: z.string().min(1),
  /** The agency named in the record, when the feed says (e.g. "NJ Turnpike Auth."). */
  agency: z.string().nullable(),
  /** The item's id in the source. */
  source_id: z.string().min(1),
});

export const TrafficItemSchema = z.object({
  /** `<feed_id>:<source id>` — stable across polls. */
  id: IdSchema,
  type: TrafficItemTypeSchema,
  location: LngLatSchema,
  severity: TrafficSeveritySchema,
  /** All lanes blocked / road closed, when the source says so (or its text states it). */
  blocking: z.boolean(),
  /** How `severity` / `blocking` were obtained: from source fields, or read from the source's own text. */
  severity_basis: z.enum(['SOURCE', 'SOURCE_TEXT', 'NONE']),
  description: z.string().min(1),
  roadway: z.string().nullable(),
  direction: z.string().nullable(),
  lanes: z.string().nullable(),
  source: TrafficSourceRefSchema,
  /** When the agency published / last updated it. Always shown. */
  published_at: IsoDateTimeSchema,
  starts_at: IsoDateTimeSchema.nullable(),
  /** Planned end, when the source gives one; past it the item is dropped. */
  expires_at: IsoDateTimeSchema.nullable(),
});
export type TrafficItem = z.infer<typeof TrafficItemSchema>;

/** Health of one feed (ops; Phase 13 dashboards read this). */
export const FeedStatusSchema = z.object({
  feed_id: IdSchema,
  name: z.string(),
  /** OK: polled recently · STALE: no successful poll within traffic.feedStaleSeconds (items withheld) · NEVER: not polled yet · DISABLED. */
  status: z.enum(['OK', 'STALE', 'NEVER', 'DISABLED']),
  last_success_at: IsoDateTimeSchema.nullable(),
  last_attempt_at: IsoDateTimeSchema.nullable(),
  last_error: z.string().nullable(),
  item_count: z.number().int().nonnegative(),
  /** What this feed can provide (adapters differ). */
  provides: z.array(z.enum(['incidents', 'roadwork', 'alerts', 'speeds'])),
});
export type FeedStatus = z.infer<typeof FeedStatusSchema>;

/** Average speed on a stretch of road (only from feeds that publish speeds). */
export const SpeedSegmentSchema = z.object({
  id: IdSchema,
  geometry: LineCoordinatesSchema.min(2),
  speed_kph: z.number().nonnegative(),
  published_at: IsoDateTimeSchema,
  source: TrafficSourceRefSchema,
});
export type SpeedSegment = z.infer<typeof SpeedSegmentSchema>;

/** GET /traffic?bbox= — current items in an area, from fresh feeds only. */
export const TrafficResponseSchema = z.object({
  items: z.array(TrafficItemSchema),
  feeds: z.array(FeedStatusSchema),
  /** Agencies' disclaimer, passed on to drivers (511NY Developer Access Agreement). */
  disclaimer: z.string().min(1),
  as_of: IsoDateTimeSchema,
});
export type TrafficResponse = z.infer<typeof TrafficResponseSchema>;

/** An item matched along a route corridor. */
export const TrafficOnRouteSchema = z.object({
  item: TrafficItemSchema,
  distance_along_route_m: z.number().nonnegative(),
  /** Severe enough to offer a (validated) reroute: blocking, or at/above traffic.reroute.minSeverity. */
  severe: z.boolean(),
});
export type TrafficOnRoute = z.infer<typeof TrafficOnRouteSchema>;

/** POST /traffic/corridor — items and speeds along a route corridor. */
export const TrafficCorridorRequestSchema = z
  .object({
    geometry: LineCoordinatesSchema.min(2),
    /** Ignore items behind this distance along the geometry (navigation: what's ahead). */
    from_along_m: z.number().nonnegative().default(0),
    /**
     * Phase 14: does the truck on this trip carry hazardous materials? Lets a HAZMAT pull-back
     * reach a trip in progress. Absent = not known, and a HAZMAT pull-back applies (fail closed).
     */
    hazmat_carrying: z.boolean().optional(),
  })
  .strict();
export type TrafficCorridorRequest = z.input<typeof TrafficCorridorRequestSchema>;

export const TrafficCorridorResponseSchema = z.object({
  on_route: z.array(TrafficOnRouteSchema),
  speeds: z.array(SpeedSegmentSchema),
  feeds: z.array(FeedStatusSchema),
  disclaimer: z.string().min(1),
  as_of: IsoDateTimeSchema,
  /**
   * Phase 14: the rollout decision for the route AHEAD of from_along_m, made again on every poll,
   * so a safety pull-back reaches a trip already under way (the app ends turn-by-turn when it is
   * PLANNING_ONLY). Absent (an older server) = no new decision: it never clears a route for
   * guidance, which only POST /route does.
   */
  guidance: GuidanceSchema.optional(),
});
export type TrafficCorridorResponse = z.infer<typeof TrafficCorridorResponseSchema>;

export const TRAFFIC_DISCLAIMER =
  'Traffic information from state agencies (511NY, 511NJ). Provided as is, without warranty; it may be incomplete or out of date. Posted signs and conditions in the field take precedence.';
