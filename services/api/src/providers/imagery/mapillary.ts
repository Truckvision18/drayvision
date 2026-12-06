import type { LngLat } from '@drayvision/shared';
import { z } from 'zod';
import { UpstreamError, type BinaryResource } from '../types.js';
import { parseJson, type HttpGet, type ImageryProvider, type StreetLevelImage } from './types.js';

/**
 * Mapillary API v4 (default street-level adapter). Verified 2026-12-06 against
 * mapillary.com/developer/api-documentation:
 *  - auth: `Authorization: OAuth <client token>` header (the token never leaves our server);
 *  - Image Radius Search: GET graph.mapillary.com/images?lat=&lng=&radius= (default and max 50 m)
 *    &limit= (max 50), "best" first (proximity, recency, 360° preference);
 *  - fields used: id, geometry, computed_geometry, captured_at (ms since epoch), compass_angle,
 *    computed_compass_angle, thumb_1024_url, creator.username;
 *  - limits: search 10,000 / min / app, entity 60,000 / min / app.
 * Terms (mapillary.com/terms, effective 2024-02-15): user content is CC BY-SA unless indicated
 * otherwise; serving downloaded images from our own servers requires the Mapillary logo and a link
 * to the Mapillary homepage or image page. See docs/RIGHTS.md (`mapillary`).
 */
const PointSchema = z.object({ type: z.literal('Point'), coordinates: z.tuple([z.number(), z.number()]) });
const ImageSchema = z.object({
  id: z.string().min(1),
  geometry: PointSchema.optional(),
  computed_geometry: PointSchema.optional(),
  captured_at: z.number().optional(),
  compass_angle: z.number().optional(),
  computed_compass_angle: z.number().optional(),
  thumb_1024_url: z.string().url().optional(),
  creator: z.object({ username: z.string().optional() }).optional(),
});
const SearchSchema = z.object({ data: z.array(ImageSchema) });
const ThumbSchema = z.object({ thumb_1024_url: z.string().url() });

export const MAPILLARY_FIELDS = 'id,geometry,computed_geometry,captured_at,compass_angle,computed_compass_angle,thumb_1024_url,creator';
export const MAPILLARY_MAX_RADIUS_M = 50;
export const MAPILLARY_HOME = 'https://www.mapillary.com';
export const MAPILLARY_TERMS = 'https://www.mapillary.com/terms';

export interface MapillaryOptions {
  baseUrl: string;
  limit: number;
  timeoutMs: number;
  maxImageBytes: number;
}

export class MapillaryImagery implements ImageryProvider {
  readonly name = 'mapillary' as const;
  readonly rightsId = 'mapillary';
  readonly searchMeter = 'mapillary' as const;
  readonly imageMeter = 'mapillary' as const;

  constructor(
    private readonly token: string,
    private readonly http: HttpGet,
    private readonly opts: MapillaryOptions,
  ) {}

  private url(path: string, params: Record<string, string>): string {
    const u = new URL(path, this.opts.baseUrl);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return u.toString();
  }

  async getStreetLevel(c: LngLat, radiusM: number): Promise<StreetLevelImage[]> {
    const url = this.url('/images', {
      fields: MAPILLARY_FIELDS,
      lat: String(c.lat),
      lng: String(c.lng),
      radius: String(Math.max(1, Math.min(MAPILLARY_MAX_RADIUS_M, Math.round(radiusM)))),
      limit: String(this.opts.limit),
    });
    const res = await this.http(url, { headers: { authorization: `OAuth ${this.token}` }, timeoutMs: this.opts.timeoutMs, maxBytes: 2_000_000 });
    if (res.status !== 200) throw new UpstreamError('Mapillary', 502, `search HTTP ${res.status}`);
    const parsed = SearchSchema.safeParse(parseJson(res));
    if (!parsed.success) throw new UpstreamError('Mapillary', 502, 'unexpected search response');
    return parsed.data.data.flatMap((d): StreetLevelImage[] => {
      const point = d.computed_geometry ?? d.geometry;
      if (!point || !d.thumb_1024_url) return [];
      const creator = d.creator?.username ?? null;
      return [
        {
          id: d.id,
          url: d.thumb_1024_url,
          attribution: { text: `© Mapillary${creator ? ` · photo by ${creator}` : ''}`, link_url: MAPILLARY_HOME, creator },
          license: { name: 'CC BY-SA', url: MAPILLARY_TERMS },
          captured_at: d.captured_at === undefined ? null : new Date(d.captured_at).toISOString(),
          captured_precision: 'DAY',
          location: { lng: point.coordinates[0], lat: point.coordinates[1] },
          heading_deg: d.computed_compass_angle ?? d.compass_angle ?? null,
        },
      ];
    });
  }

  /** Thumbnail URLs are short-lived, so the image is looked up again (entity API) instead of storing a URL. */
  async fetchImage(id: string): Promise<BinaryResource> {
    const meta = await this.http(this.url(`/${encodeURIComponent(id)}`, { fields: 'thumb_1024_url' }), {
      headers: { authorization: `OAuth ${this.token}` },
      timeoutMs: this.opts.timeoutMs,
      maxBytes: 100_000,
    });
    if (meta.status === 404) throw new UpstreamError('Mapillary', 404);
    if (meta.status !== 200) throw new UpstreamError('Mapillary', 502, `entity HTTP ${meta.status}`);
    const thumb = ThumbSchema.safeParse(parseJson(meta));
    if (!thumb.success || !thumb.data.thumb_1024_url.startsWith('https://')) throw new UpstreamError('Mapillary', 502, 'no thumbnail');
    // The CDN URL is pre-signed by Mapillary: our token is never sent to it.
    const img = await this.http(thumb.data.thumb_1024_url, { timeoutMs: this.opts.timeoutMs, maxBytes: this.opts.maxImageBytes });
    if (img.status !== 200 || !img.contentType?.startsWith('image/')) throw new UpstreamError('Mapillary', 502, `image HTTP ${img.status}`);
    return { contentType: img.contentType, body: img.body };
  }
}
