import { z } from 'zod';
import { CameraSchema } from './camera.js';
import { NavigationTargetSchema, WaitTimeObservationSchema } from './facility.js';
import { IdSchema, IsoDateTimeSchema, LngLatSchema } from './geo.js';
import { METRES_PER_MILE } from './units.js';

/**
 * NY/NJ port intelligence (Phase 11) — the pilot market.
 *
 * Ports are facilities (Phases 2/9): a terminal's location and truck entrances live in the
 * facility directory. The terminal directory adds what a drayage move needs: the port area, the
 * operator, gate hours and gate notes AS PUBLISHED, and the moves the terminal handles. Like
 * restriction records (Phase 5), every terminal record names its source and when it was last
 * verified, and a record older than `ports.staleAfterDays` is labelled stale in the app.
 *
 * Wait estimates come from three sources, in order of trust:
 *  (a) opt-in GPS: drivers who switched on "share my gate wait" for one trip. Only the time from
 *      joining the gate queue to passing the gate is kept, as an anonymous observation; the raw
 *      points are purged after `ports.tracking.rawRetentionDays`. Never shown per driver.
 *  (b) driver reports: "arrived at gate" → "cleared", a simple wait report, and corrections
 *      ("moving fast" / "stopped"), stored with the same anonymization.
 *  (c) terminal-published status, where a feed's rights allow it.
 * Every estimate carries a confidence level and its basis. There is no bare number.
 */

export const PortAreaSchema = z.enum(['PORT_NEWARK', 'PORT_ELIZABETH', 'BAYONNE', 'JERSEY_CITY', 'STATEN_ISLAND', 'BROOKLYN', 'OTHER']);
export type PortArea = z.infer<typeof PortAreaSchema>;

export const PORT_AREA_TEXT: Record<PortArea, string> = {
  PORT_NEWARK: 'Port Newark',
  PORT_ELIZABETH: 'Port Elizabeth',
  BAYONNE: 'Bayonne',
  JERSEY_CITY: 'Jersey City',
  STATEN_ISLAND: 'Staten Island',
  BROOKLYN: 'Brooklyn',
  OTHER: 'NY/NJ port area',
};

export const WeekdaySchema = z.enum(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']);
export type Weekday = z.infer<typeof WeekdaySchema>;

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM (24 h, terminal local time)');

/** One line of published gate hours, in the terminal's local time (America/New_York). */
export const GateHoursSchema = z.object({
  days: z.array(WeekdaySchema).min(1),
  open: hhmm,
  close: hhmm,
  /** e.g. "Empty returns only" — as published. */
  note: z.string().min(1).nullable().default(null),
});
export type GateHours = z.infer<typeof GateHoursSchema>;

export const MoveDirectionSchema = z.enum(['PICKUP', 'DROPOFF']);
export const MoveLoadSchema = z.enum(['LOADED', 'EMPTY']);

/** A move the terminal handles, as its published process describes it. */
export const TerminalMoveSchema = z.object({
  id: IdSchema,
  direction: MoveDirectionSchema,
  /** null where the terminal's process doesn't distinguish loaded from empty. */
  load: MoveLoadSchema.nullable(),
  /** e.g. "Import pickup (loaded)". */
  label: z.string().min(1),
  /** A gate used only for this move (one of the facility's truck entrances); null = the facility's own target. */
  entrance_id: IdSchema.nullable().default(null),
  /** The terminal's published process for this move (appointment, documents…), quoted or summarised. */
  process: z.string().min(1).nullable().default(null),
  appointment_required: z.boolean().nullable().default(null),
});
export type TerminalMove = z.infer<typeof TerminalMoveSchema>;

/** Where the directory record came from — required, like a restriction record's source. */
export const TerminalProvenanceSchema = z.object({
  source: z.string().min(1),
  source_url: z.string().url().nullable(),
  last_verified_at: IsoDateTimeSchema,
  verified_by: z.string().min(1),
});

/** A terminal directory record (`data/ports/terminals.json`). */
export const TerminalRecordSchema = z
  .object({
    facility_id: IdSchema,
    port_area: PortAreaSchema,
    operator: z.string().min(1),
    gate_hours: z.array(GateHoursSchema),
    /** Published gate notes (closures, TWIC, chassis rules…); null = none published. */
    gate_info: z.string().min(1).nullable().default(null),
    moves: z.array(TerminalMoveSchema).min(1),
    /**
     * The terminal's own status page. Display rights for its content aren't verified, so the app
     * only LINKS to it (LINK_ONLY), never shows its content.
     */
    status_link: z.object({ url: z.string().url(), label: z.string().min(1) }).nullable().default(null),
    provenance: TerminalProvenanceSchema,
  })
  .strict()
  .refine((t) => new Set(t.moves.map((m) => m.id)).size === t.moves.length, { message: 'move ids must be unique' });
export type TerminalRecord = z.infer<typeof TerminalRecordSchema>;

export const TerminalDirectoryFileSchema = z.object({ version: z.string().min(1), records: z.array(TerminalRecordSchema) });

/** Is the directory record current? Stale records are labelled, never silently shown as current. */
export const FreshnessSchema = z.object({
  state: z.enum(['CURRENT', 'STALE']),
  last_verified_at: IsoDateTimeSchema,
  source: z.string().min(1),
  source_url: z.string().url().nullable(),
  message: z.string().min(1),
});
export type Freshness = z.infer<typeof FreshnessSchema>;

// ---- wait estimates ---------------------------------------------------------------------------

export const WaitConfidenceSchema = z.enum(['HIGH', 'MEDIUM', 'LOW']);
export type WaitConfidence = z.infer<typeof WaitConfidenceSchema>;

export const WAIT_CONFIDENCE_TEXT: Record<WaitConfidence, string> = { HIGH: 'High confidence', MEDIUM: 'Medium confidence', LOW: 'Low confidence' };

export const WaitCorrectionKindSchema = z.enum(['MOVING_FAST', 'STOPPED']);
export type WaitCorrectionKind = z.infer<typeof WaitCorrectionKindSchema>;

/** What a terminal itself publishes about its gates (source (c), lowest trust), where rights allow. */
export const TerminalStatusSchema = z.object({
  as_of: IsoDateTimeSchema,
  gate: z.enum(['OPEN', 'CLOSED', 'DELAYED', 'UNKNOWN']),
  wait_minutes: z.number().int().nonnegative().nullable(),
  text: z.string().min(1),
  attribution: z.string().min(1),
});
export type TerminalStatus = z.infer<typeof TerminalStatusSchema>;

/**
 * A wait estimate. The number never travels without its confidence and its basis: how many
 * observations of which kind, how recent, and the corrections that shaped it.
 */
export const WaitEstimateSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ESTIMATE'),
    facility_id: IdSchema,
    /** Rounded minutes. `high` null = open-ended ("45 min or more"), e.g. after "gate stopped" corrections. */
    minutes: z.object({ typical: z.number().int().nonnegative(), low: z.number().int().nonnegative(), high: z.number().int().nonnegative().nullable() }),
    confidence: WaitConfidenceSchema,
    basis: z.object({
      gps_trips: z.number().int().nonnegative(),
      driver_gate_times: z.number().int().nonnegative(),
      driver_reports: z.number().int().nonnegative(),
      terminal_status: z.boolean(),
      corrections: z.object({ moving_fast: z.number().int().nonnegative(), stopped: z.number().int().nonnegative() }),
      newest_at: IsoDateTimeSchema,
      oldest_at: IsoDateTimeSchema,
      window_minutes: z.number().int().positive(),
      stale: z.boolean(),
    }),
    /** Plain words: "From 12 DrayVision trips in the last 2 h, newest 10 min ago." */
    basis_text: z.string().min(1),
    /** How corrections changed it, when they did. */
    corrections_text: z.string().min(1).nullable(),
    terminal_status: TerminalStatusSchema.nullable(),
    as_of: IsoDateTimeSchema,
  }),
  z.object({
    status: z.literal('NO_DATA'),
    facility_id: IdSchema,
    message: z.string().min(1),
    corrections_text: z.string().min(1).nullable(),
    terminal_status: TerminalStatusSchema.nullable(),
    as_of: IsoDateTimeSchema,
  }),
]);
export type WaitEstimate = z.infer<typeof WaitEstimateSchema>;

// ---- the directory as the app sees it ---------------------------------------------------------

/**
 * What the app tells a driver before they share anything — from the server's own config, so the
 * opt-in disclosure can't drift from what actually happens.
 */
export const PortSharingTermsSchema = z.object({
  /** False while driver data is switched off (rights not verified): the app hides reports and the opt-in. */
  enabled: z.boolean(),
  /** Positions are sent only within this distance of the move's gate. */
  zone_radius_m: z.number().positive(),
  /** A shared trip stops on its own after this long. */
  max_session_hours: z.number().int().positive(),
  /** Raw positions are deleted after this many days; only the anonymous wait time stays. */
  raw_retention_days: z.number().int().positive(),
  message: z.string().min(1).nullable(),
});
export type PortSharingTerms = z.infer<typeof PortSharingTermsSchema>;

/** "1.2 mi (2 km)": the sharing zone in the units drivers use, with the metric figure — one wording for API and app. */
export function zoneDistanceText(radiusM: number): string {
  const mi = (radiusM / METRES_PER_MILE).toLocaleString('en-US', { maximumFractionDigits: 1 });
  const km = (radiusM / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 });
  return `${mi} mi (${km} km)`;
}

export const TerminalSummarySchema = z.object({
  facility_id: IdSchema,
  name: z.string().min(1),
  port_area: PortAreaSchema,
  operator: z.string().min(1),
  street_address: z.string().min(1),
  target: NavigationTargetSchema,
  moves: z.array(TerminalMoveSchema),
  freshness: FreshnessSchema,
  wait: WaitEstimateSchema,
});
export type TerminalSummary = z.infer<typeof TerminalSummarySchema>;

/** GET /ports */
export const PortsResponseSchema = z.object({
  directory_version: z.string().min(1),
  terminals: z.array(TerminalSummarySchema),
  sharing: PortSharingTermsSchema,
  message: z.string().min(1).nullable(),
});
export type PortsResponse = z.infer<typeof PortsResponseSchema>;

export const NearbyCameraSchema = z.object({ camera: CameraSchema, distance_m: z.number().int().nonnegative() });

/** GET /ports/terminals/:id */
export const TerminalDetailSchema = TerminalSummarySchema.extend({
  gate_hours: z.array(GateHoursSchema),
  gate_info: z.string().nullable(),
  status_link: z.object({ url: z.string().url(), label: z.string().min(1) }).nullable(),
  /** Phase 8 cameras near the terminal (registry only), nearest first. */
  cameras: z.array(NearbyCameraSchema),
  /**
   * Each move's navigation target: the move's own gate when it is verified, else the terminal's
   * verified truck entrance — with a note saying so.
   */
  move_targets: z.array(z.object({ move_id: IdSchema, target: NavigationTargetSchema, note: z.string().min(1).nullable() })),
  sharing: PortSharingTermsSchema,
});
export type TerminalDetail = z.infer<typeof TerminalDetailSchema>;

/**
 * What Know Before You Go shows for a port move (in the destination preview). The preview's own
 * `target` is the move's navigation target and its `wait` the terminal's estimate.
 */
export const PortMovePreviewSchema = z.object({
  terminal: TerminalDetailSchema.omit({ cameras: true, move_targets: true, wait: true, target: true, sharing: true }),
  sharing: PortSharingTermsSchema,
  move: TerminalMoveSchema.nullable(),
  /** Set when the move's own gate isn't verified and navigation targets the terminal's main entrance instead. */
  target_note: z.string().min(1).nullable(),
});
export type PortMovePreview = z.infer<typeof PortMovePreviewSchema>;

// ---- driver reports (parked only) -------------------------------------------------------------

const parked = z.literal('PARKED');

export const GateEventCreateSchema = z.object({ kind: z.enum(['ARRIVED_AT_GATE', 'CLEARED_GATE']), vehicle_state: parked }).strict();
export type GateEventCreate = z.input<typeof GateEventCreateSchema>;

export const WaitReportCreateSchema = z.object({ wait_minutes: z.number().int().min(0).max(720), vehicle_state: parked }).strict();
export type WaitReportCreate = z.input<typeof WaitReportCreateSchema>;

export const WaitCorrectionCreateSchema = z.object({ kind: WaitCorrectionKindSchema, vehicle_state: parked }).strict();
export type WaitCorrectionCreate = z.input<typeof WaitCorrectionCreateSchema>;

export const PortReportResultSchema = z.object({ recorded: z.boolean(), message: z.string().min(1), wait: WaitEstimateSchema });
export type PortReportResult = z.infer<typeof PortReportResultSchema>;

// ---- opt-in GPS for one trip ------------------------------------------------------------------

/** Starting is an explicit, per-trip choice: `consent: true` must be sent with it. */
export const TrackingStartSchema = z.object({ terminal_id: IdSchema, move_id: IdSchema.nullable().default(null), consent: z.literal(true) }).strict();
export type TrackingStart = z.input<typeof TrackingStartSchema>;

/**
 * The driver's own session as the API returns it: when it started and stops, and the zone the app
 * may send points from. Never the points themselves — no endpoint returns a trace.
 */
export const TrackingSessionSchema = z.object({
  id: IdSchema,
  terminal_id: IdSchema,
  state: z.enum(['ACTIVE', 'STOPPED', 'EXPIRED']),
  started_at: IsoDateTimeSchema,
  expires_at: IsoDateTimeSchema,
  /** The app sends only points inside this circle around the gate; everything else stays on the phone. */
  zone: z.object({ center: LngLatSchema, radius_m: z.number().positive() }),
  message: z.string().min(1),
});
export type TrackingSession = z.infer<typeof TrackingSessionSchema>;

export const TrackingPointSchema = z.object({
  t: IsoDateTimeSchema,
  lng: z.number().min(-180).max(180),
  lat: z.number().min(-90).max(90),
  accuracy_m: z.number().nonnegative().nullable().default(null),
});
export type TrackingPoint = z.input<typeof TrackingPointSchema>;

export const TrackingPointsSchema = z.object({ points: z.array(TrackingPointSchema).min(1).max(500) }).strict();
/** `discarded`: points outside the zone or the session's time — never stored. */
export const TrackingPointsAckSchema = z.object({ accepted: z.number().int().nonnegative(), discarded: z.number().int().nonnegative() });
export type TrackingPointsAck = z.infer<typeof TrackingPointsAckSchema>;

export const TrackingStopResultSchema = z.object({ state: z.enum(['STOPPED', 'EXPIRED']), contributed: z.boolean(), message: z.string().min(1) });
export type TrackingStopResult = z.infer<typeof TrackingStopResultSchema>;

export const CurrentTrackingSchema = z.object({ session: TrackingSessionSchema.nullable() });

/** POST /ports/maintenance and the worker's run. */
export const PortMaintenanceReportSchema = z.object({
  ran_at: IsoDateTimeSchema,
  sessions_expired: z.number().int().nonnegative(),
  observations_from_expired: z.number().int().nonnegative(),
  raw_sessions_purged: z.number().int().nonnegative(),
  raw_points_purged: z.number().int().nonnegative(),
  raw_gate_events_purged: z.number().int().nonnegative(),
});
export type PortMaintenanceReport = z.infer<typeof PortMaintenanceReportSchema>;

/** Anonymous observations are kept as `WaitTimeObservation` (no account, no session). */
export const AnonymousWaitObservationSchema = WaitTimeObservationSchema;
