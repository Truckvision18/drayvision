import { z } from 'zod';
import { IdSchema, IsoDateTimeSchema, LineCoordinatesSchema, LngLatSchema } from './geo.js';

/**
 * Traffic cameras (Phase 8).
 *
 * A camera exists for the app ONLY if it is in the server's camera rights registry
 * (services/api/src/rights/cameras.ts, data/cameras/registry.json). The registry decides how it
 * may be shown:
 *  - AUTHORIZED_EMBED — written authorization on file: our server fetches the still at the
 *    camera's refresh interval (never per device) and the app shows it, ALWAYS with its
 *    timestamp in large type;
 *  - LINK_ONLY — name, location, a last-known condition summary and a link out to the official
 *    camera page. No image. This is a feature, not an error state;
 *  - DO_NOT_USE — never served.
 * Devices never call a camera source: every image comes from our API's still endpoint.
 */
export const CameraRightsStatusSchema = z.enum(['AUTHORIZED_EMBED', 'LINK_ONLY', 'DO_NOT_USE']);
export type CameraRightsStatus = z.infer<typeof CameraRightsStatusSchema>;

export const CameraKindSchema = z.enum(['HIGHWAY', 'BRIDGE', 'TUNNEL', 'INTERCHANGE', 'BOTTLENECK', 'PORT_APPROACH']);
export type CameraKind = z.infer<typeof CameraKindSchema>;

/** The three camera groups the app offers: highway / bridge / tunnel · interchange + bottleneck · port approach. */
export const CameraCategorySchema = z.enum(['HIGHWAY_BRIDGE_TUNNEL', 'INTERCHANGE_BOTTLENECK', 'PORT_APPROACH']);
export type CameraCategory = z.infer<typeof CameraCategorySchema>;

export function cameraCategory(kind: CameraKind): CameraCategory {
  switch (kind) {
    case 'HIGHWAY':
    case 'BRIDGE':
    case 'TUNNEL':
      return 'HIGHWAY_BRIDGE_TUNNEL';
    case 'INTERCHANGE':
    case 'BOTTLENECK':
      return 'INTERCHANGE_BOTTLENECK';
    case 'PORT_APPROACH':
      return 'PORT_APPROACH';
  }
}

export const CAMERA_CATEGORY_LABEL: Record<CameraCategory, string> = {
  HIGHWAY_BRIDGE_TUNNEL: 'Highway / bridge / tunnel',
  INTERCHANGE_BOTTLENECK: 'Interchange / bottleneck',
  PORT_APPROACH: 'Port approach',
};

/**
 * Last-known conditions at a camera: the nearest reported item from our (rights-cleared, fresh)
 * traffic feeds, in the source's own words, with its published time and attribution. Null when
 * nothing is reported nearby — we never claim "all clear" from silence.
 */
export const CameraConditionSchema = z.object({
  summary: z.string().min(1),
  /** When the agency published / last updated the report. Always shown. */
  as_of: IsoDateTimeSchema,
  attribution: z.string().min(1),
  /** Further reports near this camera beyond the one summarised. */
  more: z.number().int().nonnegative(),
});
export type CameraCondition = z.infer<typeof CameraConditionSchema>;

export const CameraSourceRefSchema = z.object({
  id: IdSchema,
  name: z.string().min(1),
  /** Who operates the camera, e.g. "NYSDOT", "NJ Turnpike Authority". */
  operator: z.string().min(1),
  /** Shown with the camera, always. */
  attribution: z.string().min(1),
});

const cameraBase = {
  id: IdSchema,
  name: z.string().min(1),
  kind: CameraKindSchema,
  category: CameraCategorySchema,
  location: LngLatSchema,
  roadway: z.string().nullable(),
  /** Direction the camera looks / the traffic it watches, as the source states it. Null if not provided. */
  direction: z.string().nullable(),
  /** Compass heading the camera faces, degrees, if the source provides it. */
  heading_deg: z.number().min(0).max(360).nullable(),
  source: CameraSourceRefSchema,
  condition: CameraConditionSchema.nullable(),
};

/** Authorized for embedding: the app fetches `still_url` (OUR API) — never the upstream image. */
export const EmbedCameraSchema = z.object({
  ...cameraBase,
  display: z.literal('EMBED'),
  still_url: z.string().url(),
  /** How often a new image can exist; the app never asks more often than this. */
  refresh_interval_s: z.number().int().positive(),
  official_page_url: z.string().url().nullable(),
});

/** Link-out: name, location, condition and the official camera page. Never an image. */
export const LinkOnlyCameraSchema = z.object({
  ...cameraBase,
  display: z.literal('LINK_ONLY'),
  official_page_url: z.string().url(),
});

export const CameraSchema = z.discriminatedUnion('display', [EmbedCameraSchema, LinkOnlyCameraSchema]);
export type Camera = z.infer<typeof CameraSchema>;
export type EmbedCamera = z.infer<typeof EmbedCameraSchema>;
export type LinkOnlyCamera = z.infer<typeof LinkOnlyCameraSchema>;

/** GET /cameras?bbox= — registered, servable cameras in view (map layer, parked only). */
export const CamerasResponseSchema = z.object({
  cameras: z.array(CameraSchema),
  registry_version: z.string().min(1),
  as_of: IsoDateTimeSchema,
});
export type CamerasResponse = z.infer<typeof CamerasResponseSchema>;

/** POST /cameras/corridor — cameras along a route, nearest-first. */
export const CameraCorridorRequestSchema = z
  .object({
    geometry: LineCoordinatesSchema.min(2),
    /** Where the truck is along the geometry: cameras behind it are left out. */
    from_along_m: z.number().nonnegative().default(0),
  })
  .strict();
export type CameraCorridorRequest = z.input<typeof CameraCorridorRequestSchema>;

export const CameraOnRouteSchema = z.object({
  camera: CameraSchema,
  /** Distance along the route geometry to the camera's nearest point (metres). */
  distance_along_route_m: z.number().nonnegative(),
  /** How far the camera sits from the route line (metres). */
  offset_m: z.number().nonnegative(),
});
export type CameraOnRoute = z.infer<typeof CameraOnRouteSchema>;

export const CameraCorridorResponseSchema = z.object({
  /** Nearest-first: ordered by distance ahead of `from_along_m`. */
  cameras: z.array(CameraOnRouteSchema),
  registry_version: z.string().min(1),
  as_of: IsoDateTimeSchema,
});
export type CameraCorridorResponse = z.infer<typeof CameraCorridorResponseSchema>;

export const CameraImageTypeSchema = z.enum(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

/**
 * GET /cameras/:id/still — one image AND its timestamp, in one response, so the time shown is
 * always the time of the exact image shown. An image cannot be expressed without a timestamp.
 *  - timestamp_kind CAPTURED: the source's own time for the image (HTTP Last-Modified);
 *    RETRIEVED: the source gave none, so it's when our server fetched it — the app says so.
 *  - STALE: the newest image is older than the server's maximum age — not shipped at all.
 *  - UNAVAILABLE: no image right now (source down / still being fetched).
 */
export const CameraStillSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('OK'),
    camera_id: IdSchema,
    image: z.object({ content_type: CameraImageTypeSchema, data_base64: z.string().min(1) }),
    timestamp: IsoDateTimeSchema,
    timestamp_kind: z.enum(['CAPTURED', 'RETRIEVED']),
    retrieved_at: IsoDateTimeSchema,
    attribution: z.string().min(1),
    /** No newer image will be fetched before this; asking earlier returns the same image. */
    next_refresh_at: IsoDateTimeSchema,
  }),
  z.object({
    status: z.literal('STALE'),
    camera_id: IdSchema,
    last_timestamp: IsoDateTimeSchema,
    message: z.string().min(1),
  }),
  z.object({
    status: z.literal('UNAVAILABLE'),
    camera_id: IdSchema,
    message: z.string().min(1),
    retry_after_s: z.number().int().positive(),
  }),
]);
export type CameraStill = z.infer<typeof CameraStillSchema>;
