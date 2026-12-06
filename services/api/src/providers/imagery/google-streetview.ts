import type { LngLat } from '@drayvision/shared';
import { z } from 'zod';
import { UpstreamError, type BinaryResource } from '../types.js';
import { bearingDeg, parseJson, type HttpGet, type ImageryProvider, type StreetLevelImage } from './types.js';

/**
 * Google Street View Static API: the FALLBACK street-level adapter, used only where Mapillary has
 * no suitable image (service.ts decides). Interactive Street View is out of scope for v1.
 * Verified 2026-12-06 (developers.google.com/maps/documentation/streetview, pages updated 2026-11-19):
 *  - metadata: GET maps.googleapis.com/maps/api/streetview/metadata?location=lat,lng&key= →
 *    { status: OK | ZERO_RESULTS | NOT_FOUND | …, pano_id, date "YYYY-MM", location, copyright };
 *    "without consuming quota" (SKU 3168-48A9-5C8C, free cap "Unlimited");
 *  - image: GET …/streetview?size=WxH (max 640×640)&pano=|location=&heading=&fov=&radius=
 *    &source=outdoor&return_error_code=true&key= — the paid Static Street View SKU 9BD0-A2EE-44C3
 *    (10,000 free events / month, then $7.00 per 1,000 up to 100,000; docs/COSTS.md);
 *  - policies: no pre-fetching / storing / caching except panorama IDs; attribution "Google Maps"
 *    shown with the image; Street View imagery and a non-Google map may not share a screen
 *    (Terms §3.2.3(e)) — the app opens these images on their own screen.
 * Every call is metered; the image bytes are never cached (rights: google-imagery).
 */
const MetadataSchema = z.object({
  status: z.string(),
  pano_id: z.string().min(1).optional(),
  date: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  location: z.object({ lat: z.number(), lng: z.number() }).optional(),
  copyright: z.string().optional(),
});

/** Google's attribution text for Street View content shown off a Google map (policies page). */
export const GOOGLE_MAPS_ATTRIBUTION = 'Google Maps';

export interface GoogleStreetViewOptions {
  baseUrl: string;
  size: string;
  fovDeg: number;
  timeoutMs: number;
  maxImageBytes: number;
}

export class GoogleStreetViewImagery implements ImageryProvider {
  readonly name = 'google' as const;
  readonly rightsId = 'google-imagery';
  readonly searchMeter = 'imagery_metadata' as const;
  readonly imageMeter = 'imagery' as const;

  constructor(
    private readonly key: string,
    private readonly http: HttpGet,
    private readonly opts: GoogleStreetViewOptions,
  ) {}

  private url(path: string, params: Record<string, string>, withKey: boolean): string {
    const u = new URL(path, this.opts.baseUrl);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    if (withKey) u.searchParams.set('key', this.key);
    return u.toString();
  }

  async getStreetLevel(target: LngLat, radiusM: number): Promise<StreetLevelImage[]> {
    const params = { location: `${target.lat},${target.lng}`, radius: String(Math.round(radiusM)), source: 'outdoor' };
    const res = await this.http(this.url('/maps/api/streetview/metadata', params, true), { timeoutMs: this.opts.timeoutMs, maxBytes: 100_000 });
    if (res.status !== 200) throw new UpstreamError('Google Street View', 502, `metadata HTTP ${res.status}`);
    const meta = MetadataSchema.safeParse(parseJson(res));
    if (!meta.success) throw new UpstreamError('Google Street View', 502, 'unexpected metadata response');
    const m = meta.data;
    if (m.status === 'ZERO_RESULTS' || m.status === 'NOT_FOUND') return [];
    if (m.status !== 'OK') throw new UpstreamError('Google Street View', 502, `metadata status ${m.status}`);
    if (!m.pano_id || !m.location) return [];
    const location = { lng: m.location.lng, lat: m.location.lat };
    return [
      {
        id: m.pano_id,
        // No key in the reference: it is added only on the server-side image request.
        url: this.url('/maps/api/streetview', { pano: m.pano_id }, false),
        attribution: { text: GOOGLE_MAPS_ATTRIBUTION, link_url: null, creator: null },
        license: null,
        captured_at: m.date ? `${m.date}-01T00:00:00.000Z` : null,
        captured_precision: 'MONTH',
        location,
        // Point the camera from the panorama at the target (the entrance or address point).
        heading_deg: Math.round(bearingDeg(location, target)) % 360,
      },
    ];
  }

  async fetchImage(panoId: string, { headingDeg }: { headingDeg: number | null }): Promise<BinaryResource> {
    const params: Record<string, string> = { size: this.opts.size, pano: panoId, fov: String(this.opts.fovDeg), return_error_code: 'true' };
    if (headingDeg !== null) params.heading = String(Math.round(headingDeg) % 360);
    const res = await this.http(this.url('/maps/api/streetview', params, true), { timeoutMs: this.opts.timeoutMs, maxBytes: this.opts.maxImageBytes });
    if (res.status === 404) throw new UpstreamError('Google Street View', 404);
    if (res.status !== 200 || !res.contentType?.startsWith('image/')) throw new UpstreamError('Google Street View', 502, `image HTTP ${res.status}`);
    return { contentType: res.contentType, body: res.body };
  }
}
