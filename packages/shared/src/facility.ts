import { z } from 'zod';
import { IdSchema, IsoDateTimeSchema, LngLatSchema } from './geo.js';

/** How a truck entrance's location is known. */
export const EntranceSourceSchema = z.enum(['OFFICIAL', 'DRIVER_VERIFIED', 'UNVERIFIED']);
export type EntranceSource = z.infer<typeof EntranceSourceSchema>;

/**
 * Why an entrance is under review (Phase 10). A single "entrance moved / closed" report, or a
 * driver saying the entrance is wrong, flags it at once. Until a reviewer decides, the entrance is
 * NOT a navigation target and Know Before You Go shows the dispute.
 */
export const EntranceReviewReasonSchema = z.enum(['REPORTED_MOVED_OR_CLOSED', 'REPORTED_WRONG']);
export type EntranceReviewReason = z.infer<typeof EntranceReviewReasonSchema>;

export const EntranceReviewSchema = z.object({
  state: z.literal('NEEDS_REVIEW'),
  reason: EntranceReviewReasonSchema,
  reported_at: IsoDateTimeSchema,
  /** The report (an ENTRANCE_MOVED_CLOSED photo contribution) or validation that raised it. */
  raised_by: z.object({ kind: z.enum(['CONTRIBUTION', 'VALIDATION']), id: IdSchema }),
});
export type EntranceReview = z.infer<typeof EntranceReviewSchema>;

/**
 * Where trucks actually enter — often not the street address. Navigation to a facility targets
 * its VERIFIED truck entrance (Phase 9); see `navigationTarget`.
 *
 * Driver entrances (Phase 10): UNVERIFIED → DRIVER_VERIFIED (2 independent confirmations or 1
 * moderator approval) → NEEDS_REVIEW (a moved/closed report or "entrance wrong"; `review` set)
 * → back to DRIVER_VERIFIED (reviewer upholds it) or retired. A DRIVER_VERIFIED entrance nobody
 * has confirmed for contributions.decayAfterDays decays to UNVERIFIED (`decayed_at`).
 */
export const TruckEntranceSchema = z
  .object({
    id: IdSchema,
    coords: LngLatSchema,
    street: z.string().min(1),
    is_primary: z.boolean(),
    verified_by: z.string().min(1).nullable(),
    verified_at: IsoDateTimeSchema.nullable(),
    source: EntranceSourceSchema,
    /** Free text: hours, gate number, "enter from Corbin St only", ... */
    notes: z.string().nullable().default(null),
    /** Last time a driver or moderator confirmed it is still right (null = only at verification). */
    last_confirmed_at: IsoDateTimeSchema.nullable().default(null),
    /** Open dispute; while set the entrance is not verified for navigation. */
    review: EntranceReviewSchema.nullable().default(null),
    /** The driver contribution it came from (null for directory / official entrances). */
    contribution_id: IdSchema.nullable().default(null),
    /** When a DRIVER_VERIFIED entrance decayed to UNVERIFIED for want of confirmation. */
    decayed_at: IsoDateTimeSchema.nullable().default(null),
  })
  .refine((e) => e.source === 'UNVERIFIED' || (e.verified_by !== null && e.verified_at !== null), {
    message: 'OFFICIAL / DRIVER_VERIFIED entrances need verified_by and verified_at',
  });
export type TruckEntrance = z.output<typeof TruckEntranceSchema>;

export const PlaceDetailSchema = z.object({
  coords: LngLatSchema.nullable(),
  description: z.string().min(1),
});
export type PlaceDetail = z.infer<typeof PlaceDetailSchema>;

export const DockSchema = z.object({
  id: IdSchema,
  label: z.string().min(1),
  coords: LngLatSchema.nullable(),
  notes: z.string().nullable().default(null),
});
export type Dock = z.output<typeof DockSchema>;

export const FacilityNoteSchema = z.object({
  text: z.string().min(1),
  source: EntranceSourceSchema,
  created_at: IsoDateTimeSchema,
});
export type FacilityNote = z.infer<typeof FacilityNoteSchema>;

export const VerificationStateSchema = z.enum(['UNVERIFIED', 'PARTIALLY_VERIFIED', 'VERIFIED']);
export type VerificationState = z.infer<typeof VerificationStateSchema>;

export const FacilityKindSchema = z.enum(['PORT_TERMINAL', 'RAIL_RAMP', 'WAREHOUSE', 'CONTAINER_YARD', 'TRUCK_PARKING', 'SCALE', 'FUEL']);
export type FacilityKind = z.infer<typeof FacilityKindSchema>;

export const FacilitySchema = z
  .object({
    id: IdSchema,
    name: z.string().min(1),
    kind: FacilityKindSchema,
    street_address: z.string().min(1),
    /**
     * Where the street address sits on the map (Phase 9). Navigation uses it ONLY when the facility
     * has no verified truck entrance — and then says so plainly. Never a target otherwise.
     */
    address_location: LngLatSchema.nullable().default(null),
    truck_entrances: z.array(TruckEntranceSchema),
    receiving_office: PlaceDetailSchema.nullable().default(null),
    staging_area: PlaceDetailSchema.nullable().default(null),
    /** Where trucks may wait or park (Phase 9 preview: "parking notes"). */
    parking: PlaceDetailSchema.nullable().default(null),
    docks: z.array(DockSchema).default([]),
    notes: z.array(FacilityNoteSchema).default([]),
    verification_state: VerificationStateSchema,
    requires_twic: z.boolean().default(false),
  })
  .refine((f) => f.truck_entrances.filter((e) => e.is_primary).length <= 1, { message: 'at most one primary truck entrance' })
  .refine((f) => f.truck_entrances.length === 0 || f.truck_entrances.some((e) => e.is_primary), {
    message: 'a facility with truck entrances must mark one as primary',
  });
export type Facility = z.output<typeof FacilitySchema>;

export function primaryEntrance(f: Facility): TruckEntrance | null {
  return f.truck_entrances.find((e) => e.is_primary) ?? null;
}

/**
 * Verified = an official source or a driver verification, with who and when on record, and no open
 * dispute. An entrance under review (`review` set) is not a navigation target until a reviewer decides.
 */
export function isVerifiedEntrance(e: TruckEntrance): boolean {
  return e.source !== 'UNVERIFIED' && e.verified_by !== null && e.verified_at !== null && e.review === null;
}

/** The date the entrance was last known good: the latest confirmation, else its verification. */
export function entranceLastConfirmed(e: TruckEntrance): string | null {
  return e.last_confirmed_at ?? e.verified_at;
}

/** The verified entrance navigation targets: the primary when it is verified, else the first verified one. */
export function verifiedEntrance(f: Facility): TruckEntrance | null {
  const primary = primaryEntrance(f);
  if (primary && isVerifiedEntrance(primary)) return primary;
  return f.truck_entrances.find(isVerifiedEntrance) ?? null;
}

export const NOT_VERIFIED_NAVIGATING_TO_ADDRESS = 'Truck entrance not yet verified — navigating to address';

/**
 * Where navigation goes for a facility (Phase 9). The verified truck entrance's coordinates when
 * one exists — never the street-address point. Without one, the address point, said plainly. With
 * neither, nowhere: DrayVision will not guess a point for a truck.
 */
export const NavigationTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('VERIFIED_ENTRANCE'),
    coords: LngLatSchema,
    entrance_id: IdSchema,
    street: z.string().min(1),
    message: z.string().min(1),
  }),
  z.object({
    kind: z.literal('ADDRESS_POINT'),
    coords: LngLatSchema,
    entrance_id: z.null(),
    street: z.null(),
    message: z.literal(NOT_VERIFIED_NAVIGATING_TO_ADDRESS),
  }),
  z.object({
    kind: z.literal('NONE'),
    coords: z.null(),
    entrance_id: z.null(),
    street: z.null(),
    message: z.string().min(1),
  }),
]);
export type NavigationTarget = z.infer<typeof NavigationTargetSchema>;

export function navigationTarget(f: Facility): NavigationTarget {
  const entrance = verifiedEntrance(f);
  if (entrance) {
    return {
      kind: 'VERIFIED_ENTRANCE',
      coords: entrance.coords,
      entrance_id: entrance.id,
      street: entrance.street,
      message: `Navigation targets the verified truck entrance on ${entrance.street}, not the street address.`,
    };
  }
  if (f.address_location) {
    return { kind: 'ADDRESS_POINT', coords: f.address_location, entrance_id: null, street: null, message: NOT_VERIFIED_NAVIGATING_TO_ADDRESS };
  }
  return {
    kind: 'NONE',
    coords: null,
    entrance_id: null,
    street: null,
    message: `${f.name} has no verified truck entrance and no address location on file yet, so DrayVision can't route a truck there.`,
  };
}

export const WaitTimeObservationSchema = z.object({
  facility_id: IdSchema,
  observed_at: IsoDateTimeSchema,
  wait_minutes: z.number().int().nonnegative(),
  /**
   * GEOFENCE_DWELL: an opt-in GPS trip (Phase 11); DRIVER_GATE_TIMES: "arrived at gate" → "cleared";
   * DRIVER_REPORT: a driver's wait report; TERMINAL_FEED: terminal-published status.
   * Anonymous: no account, device or session is stored with an observation.
   */
  source: z.enum(['DRIVER_REPORT', 'DRIVER_GATE_TIMES', 'GEOFENCE_DWELL', 'TERMINAL_FEED']),
});
export type WaitTimeObservation = z.infer<typeof WaitTimeObservationSchema>;

/** Sponsored content is ALWAYS labelled "Sponsored" in the UI and never styled as a safety marker. */
export const SponsoredListingSchema = z.object({
  id: IdSchema,
  facility_id: IdSchema.nullable(),
  title: z.string().min(1),
  location: LngLatSchema,
  label: z.literal('Sponsored'),
  active_from: IsoDateTimeSchema,
  active_to: IsoDateTimeSchema,
});
export type SponsoredListing = z.infer<typeof SponsoredListingSchema>;

export const FacilitiesResponseSchema = z.object({ facilities: z.array(FacilitySchema) });
export const SponsoredResponseSchema = z.object({ listings: z.array(SponsoredListingSchema) });
