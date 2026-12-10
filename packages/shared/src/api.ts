import { z } from 'zod';
import { REQUIRED_PROFILE_FIELDS, TruckProfileSchema } from './truck.js';

/** Machine-readable error codes. Clients switch on `error`, show `message`. */
export const ApiErrorCodeSchema = z.enum([
  'BAD_REQUEST',
  'UNAUTHENTICATED',
  'NOT_FOUND',
  'PROFILE_NOT_FOUND',
  'PROFILE_INCOMPLETE',
  'PROFILE_LIMIT_REACHED',
  'VERSION_CONFLICT',
  'FACILITY_NO_TRUCK_ENTRANCE',
  'NO_ROUTE',
  'RATE_LIMITED',
  'RIGHTS_DENIED',
  'BUDGET_EXCEEDED',
  'NOT_IMPLEMENTED',
  'TILE_SOURCE_CHANGED',
  'UPSTREAM_UNAVAILABLE',
  'SAFETY_LOG_UNAVAILABLE',
  'DATASET_VERSION_UNAVAILABLE',
  'REPORT_NOT_PARKED',
  'REPORT_STATE_CONFLICT',
  /** Phase 8: the camera is not in the camera rights registry — it cannot be served. */
  'CAMERA_NOT_REGISTERED',
  /** Phase 8: the camera may be linked to (official page), never embedded. */
  'CAMERA_LINK_ONLY',
  /** Phase 10: contributions are made only while parked. */
  'NOT_PARKED',
  /** Phase 10: photography is prohibited where the photo was taken / of this facility. */
  'PHOTO_PROHIBITED_LOCATION',
  /** Phase 10: no face / plate redaction is configured, so photos are refused (fail closed). */
  'PHOTO_REDACTION_UNAVAILABLE',
  /** Phase 10: not a JPEG / PNG we can process, or too large. */
  'UNSUPPORTED_IMAGE',
  /** Phase 10: NEW accounts can't validate until a moderator approves one of their contributions. */
  'CONTRIBUTOR_NOT_ESTABLISHED',
  'CONTRIBUTOR_SUSPENDED',
  /** Phase 10: you can't confirm your own contribution, or confirm the same thing twice too soon. */
  'VALIDATION_NOT_ALLOWED',
  'CONTRIBUTION_STATE_CONFLICT',
  'INTERNAL',
  /** Phase 11: this port-tracking session has ended (stopped, expired) — nothing more is recorded. */
  'TRACKING_ENDED',
  /** Phase 11: this port-tracking session has sent as many points as one trip can. */
  'TRACKING_LIMIT',
  /** Phase 12: an advertiser or listing with this id already exists. */
  'ALREADY_EXISTS',
  /**
   * Phase 13: the API's startup checks haven't all passed (or one failed since): config, keys,
   * database, routing engine + its data version, rights registry, safety self-check. No route is
   * served against unknown data versions.
   */
  'NOT_READY',
  /** Phase 13: a non-essential metered feature is paused because the monthly budget is used up. */
  'FEATURE_PAUSED',
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;

export const ApiErrorSchema = z.object({
  error: ApiErrorCodeSchema,
  message: z.string(),
  /** PROFILE_INCOMPLETE only. */
  missing_fields: z.array(z.enum(REQUIRED_PROFILE_FIELDS)).optional(),
  /** VERSION_CONFLICT only: the server's current version. */
  current_version: z.number().int().optional(),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

export const ProfilesResponseSchema = z.object({ profiles: z.array(TruckProfileSchema) });
