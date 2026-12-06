import { z } from 'zod';
import { IdSchema, IsoDateTimeSchema, LngLatSchema } from './geo.js';
import { FacilityKindSchema, FacilitySchema, NavigationTargetSchema } from './facility.js';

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

/** Verified driver photos come from the Phase 10 contribution flow. Until then: none, said plainly. */
export const DriverPhotoSchema = z.object({
  id: IdSchema,
  image_path: z.string().min(1),
  labels: z.array(z.string().min(1)).min(1),
  captured_at: IsoDateTimeSchema,
});
export const DriverPhotosSchema = z.object({
  status: z.enum(['OK', 'NONE_YET']),
  photos: z.array(DriverPhotoSchema),
  message: z.string().min(1).nullable(),
});
export type DriverPhotos = z.infer<typeof DriverPhotosSchema>;

/** Recent reported conditions at the facility, each with its age and validation state. */
export const FacilityConditionSchema = z.object({
  id: IdSchema,
  kind: z.enum(['STAGING', 'WAIT', 'PARKING', 'ENTRANCE_CHANGE']),
  summary: z.string().min(1),
  reported_at: IsoDateTimeSchema,
  age_s: z.number().int().nonnegative(),
  validation: z.enum(['UNVALIDATED', 'CONFIRMED', 'DISPUTED']),
  source: z.string().min(1),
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

/** GET /facilities/:id/preview */
export const DestinationPreviewSchema = z.object({
  facility: FacilitySchema,
  target: NavigationTargetSchema,
  street_level: StreetLevelSchema,
  aerial: AerialViewSchema,
  driver_photos: DriverPhotosSchema,
  conditions: FacilityConditionsSchema,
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
