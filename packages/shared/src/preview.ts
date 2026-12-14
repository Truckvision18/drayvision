import { z } from 'zod';
import { PortMovePreviewSchema, WaitEstimateSchema } from './port.js';
import { IdSchema, IsoDateTimeSchema, LngLatSchema } from './geo.js';
import { PhotoLabelSchema } from './contribution.js';
import { EntranceReviewReasonSchema, FacilityKindSchema, FacilitySchema, NavigationTargetSchema } from './facility.js';

/**
 * Destination Preview & Know Before You Go (Phase 9).
 *
 * The preview shows, in order: the verified truck entrance and how navigation targets it, street-
 * level imagery, the aerial view, verified driver photos (Phase 10) and the facility's notes.
 * Every image carries its attribution, licence and capture date; an old or distant image says so.
 * Devices never call an imagery provider: every image comes through our API (`image_path`).
 */

export const StreetImageProviderSchema = z.enum(['mapillary', 'google', 'mock']);
export type StreetImageProvider = z.infer<typeof StreetImageProviderSchema>;

export const ImageAttributionSchema = z.object({
  /** Shown with the image, always. */
  text: z.string().min(1),
  /** Where the attribution links (null where the provider's rules ask for none). */
  link_url: z.string().url().nullable(),
  creator: z.string().min(1).nullable(),
  /** Licence name, e.g. "CC BY-SA"; null for proprietary imagery shown under the provider's terms. */
  license: z.string().min(1).nullable(),
  license_url: z.string().url().nullable(),
});
export type ImageAttribution = z.infer<typeof ImageAttributionSchema>;

export const StreetImageSchema = z.object({
  id: IdSchema,
  provider: StreetImageProviderSchema,
  /** Our API path for the image bytes. */
  image_path: z.string().startsWith('/imagery/street/'),
  location: LngLatSchema,
  /** Distance from the navigation target (the verified entrance, or the address point). */
  distance_m: z.number().nonnegative(),
  heading_deg: z.number().min(0).max(360).nullable(),
  captured_at: IsoDateTimeSchema,
  /** Mapillary gives a timestamp; Google gives a month ("2016-05"), so the app shows only the month. */
  captured_precision: z.enum(['DAY', 'MONTH']),
  /** OLD: older than the server's imagery.oldAfterDays. Labelled as old; never presented as current. */
  age: z.enum(['RECENT', 'OLD']),
  /** DISTANT: taken farther than imagery.nearM from the target. Labelled with its distance. */
  proximity: z.enum(['NEAR', 'DISTANT']),
  attribution: ImageAttributionSchema,
  /**
   * Google Maps Platform Terms §3.2.3(e)(ii): Street View imagery and a non-Google map may not be
   * shown on the same screen. DrayVision's maps are MapLibre + MapTiler, so a Google image opens
   * only on its own screen with no map.
   */
  display: z.enum(['INLINE', 'OWN_SCREEN_ONLY']),
});
export type StreetImage = z.infer<typeof StreetImageSchema>;

export const StreetLevelSchema = z.object({
  status: z.enum(['OK', 'NO_COVERAGE', 'UNAVAILABLE']),
  provider: StreetImageProviderSchema.nullable(),
  /** True when the images came from the fallback adapter (the primary had no suitable image). */
  fallback_used: z.boolean(),
  images: z.array(StreetImageSchema),
  message: z.string().min(1).nullable(),
});
export type StreetLevel = z.infer<typeof StreetLevelSchema>;

export const AerialViewSchema = z.object({
  status: z.enum(['OK', 'NOT_CONFIGURED']),
  /** The navigation target (or the best-known facility point); null when nothing is on file. */
  center: LngLatSchema.nullable(),
  zoom: z.number().min(0).max(22),
  /** Satellite (hybrid) style for MapLibre, from the tile provider; null when not configured. */
  style_url: z.string().url().nullable(),
  attribution: z.string().min(1),
  message: z.string().min(1).nullable(),
});
export type AerialView = z.infer<typeof AerialViewSchema>;

/**
 * Verified driver photos (Phase 10): blurred, metadata-free public copies that a moderator or two
 * independent drivers verified. Each shows its capture date and the last time someone confirmed it.
 */
export const DriverPhotoSchema = z.object({
  id: IdSchema,
  /** Our API path for the public copy. */
  image_path: z.string().startsWith('/contributions/'),
  labels: z.array(PhotoLabelSchema).min(1),
  captured_at: IsoDateTimeSchema,
  /** EXIF capture time when the photo had one; otherwise what the device said, or the upload time. */
  captured_at_source: z.enum(['EXIF', 'DEVICE', 'UPLOAD_TIME']),
  last_confirmed_at: IsoDateTimeSchema.nullable(),
  verified_via: z.enum(['MODERATOR', 'DRIVER_CONFIRMATIONS']),
  /** DISPUTED: a driver said it is outdated or the entrance is wrong; a reviewer is checking. */
  status: z.enum(['VERIFIED', 'DISPUTED']),
  dispute: z.string().min(1).nullable(),
  /** The entrance pin, for TRUCK_ENTRANCE photos. */
  pin: LngLatSchema.nullable(),
  attribution: z.string().min(1),
});
export type DriverPhoto = z.infer<typeof DriverPhotoSchema>;
export const DriverPhotosSchema = z.object({
  status: z.enum(['OK', 'NONE_YET']),
  photos: z.array(DriverPhotoSchema),
  message: z.string().min(1).nullable(),
});
export type DriverPhotos = z.infer<typeof DriverPhotosSchema>;

/** Recent reported conditions at the facility, each with its age and validation state. */
export const FacilityConditionSchema = z.object({
  id: IdSchema,
  kind: z.enum(['STAGING', 'WAIT', 'PARKING', 'ENTRANCE_CHANGE', 'ENTRANCE_BLOCKED', 'CONSTRUCTION']),
  summary: z.string().min(1),
  reported_at: IsoDateTimeSchema,
  age_s: z.number().int().nonnegative(),
  /** CONFIRMED: an official feed, or reported independently by more than one driver. */
  validation: z.enum(['UNVALIDATED', 'CONFIRMED', 'DISPUTED']),
  source: z.string().min(1),
  /** Driver condition reports expire on their own (Phase 10); null for other kinds. */
  expires_at: IsoDateTimeSchema.nullable().default(null),
});
export type FacilityCondition = z.infer<typeof FacilityConditionSchema>;

export const NO_DATA_WONT_GUESS = 'No data — we won’t guess.';

export const FacilityConditionsSchema = z.object({
  status: z.enum(['OK', 'NO_DATA']),
  reports: z.array(FacilityConditionSchema),
  /** Reports older than this are not shown. */
  max_age_s: z.number().int().positive(),
  message: z.string().min(1).nullable(),
});
export type FacilityConditions = z.infer<typeof FacilityConditionsSchema>;

/** An entrance a driver reported moved / closed / wrong: not used for navigation until a reviewer decides. */
export const EntranceDisputeSchema = z.object({
  entrance_id: IdSchema,
  street: z.string().min(1),
  reason: EntranceReviewReasonSchema,
  reported_at: IsoDateTimeSchema,
  message: z.string().min(1),
});
export type EntranceDispute = z.infer<typeof EntranceDisputeSchema>;

/** GET /facilities/:id/preview */
export const DestinationPreviewSchema = z.object({
  facility: FacilitySchema,
  target: NavigationTargetSchema,
  /** Disputed entrances (Phase 10), shown in Know Before You Go. */
  entrance_disputes: z.array(EntranceDisputeSchema).default([]),
  street_level: StreetLevelSchema,
  aerial: AerialViewSchema,
  driver_photos: DriverPhotosSchema,
  conditions: FacilityConditionsSchema,
  /** Phase 11: the wait estimate, always with its confidence and basis (any facility with data). */
  wait: WaitEstimateSchema.nullable().default(null),
  /** Phase 11: the terminal and the chosen move, for a port terminal in the directory. */
  port: PortMovePreviewSchema.nullable().default(null),
  generated_at: IsoDateTimeSchema,
});
export type DestinationPreview = z.infer<typeof DestinationPreviewSchema>;

/** GET /destinations/resolve?q= — a typed delivery address (or name) → facilities in our directory. */
export const DestinationMatchSchema = z.object({
  facility_id: IdSchema,
  name: z.string().min(1),
  kind: FacilityKindSchema,
  street_address: z.string().min(1),
  matched_on: z.enum(['ADDRESS', 'NAME']),
  target_kind: z.enum(['VERIFIED_ENTRANCE', 'ADDRESS_POINT', 'NONE']),
});
export type DestinationMatch = z.infer<typeof DestinationMatchSchema>;

export const DestinationResolveResponseSchema = z.object({
  query: z.string(),
  matches: z.array(DestinationMatchSchema),
  message: z.string().min(1).nullable(),
});
export type DestinationResolveResponse = z.infer<typeof DestinationResolveResponseSchema>;
