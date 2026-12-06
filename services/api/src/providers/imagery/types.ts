import type { LngLat, StreetImageProvider } from '@drayvision/shared';
import type { MeteredProvider } from '../../../config/index.js';
import type { BinaryResource } from '../types.js';

/**
 * Street-level imagery (Phase 9): `getStreetLevel(coords, radius) → images[]`, each with its URL,
 * attribution, capture date and licence. Mapillary is the default adapter; Google Street View
 * Static is the fallback, used only when Mapillary has no suitable image (see service.ts).
 *
 * `url` is the provider's own reference. It never reaches a device: the app loads every image
 * through GET /imagery/street/:provider/:id, and Google's request needs our key.
 */
export interface StreetLevelImage {
  id: string;
  url: string;
  attribution: { text: string; link_url: string | null; creator: string | null };
  license: { name: string; url: string | null } | null;
  /** ISO capture time, or null when the provider gave none. An undated image is never shown. */
  captured_at: string | null;
  captured_precision: 'DAY' | 'MONTH';
  location: LngLat;
  /** Camera heading, degrees from north (Google: pointed at the target). */
  heading_deg: number | null;
}

export interface ImageryProvider {
  readonly name: StreetImageProvider;
  readonly rightsId: string;
  /** Meter bucket for the coverage search. Free calls are counted too (rate limits, Phase 13 actuals). */
  readonly searchMeter: MeteredProvider;
  /** Meter bucket for the image bytes (Google: the paid Static Street View SKU). */
  readonly imageMeter: MeteredProvider;
  getStreetLevel(coords: LngLat, radiusM: number): Promise<StreetLevelImage[]>;
  fetchImage(id: string, opts: { headingDeg: number | null }): Promise<BinaryResource>;
}

/** The imagery adapters a deployment runs with. `fallback` is null when no fallback is configured. */
export interface ImageryProviders {
  primary: ImageryProvider;
  fallback: ImageryProvider | null;
}

export interface HttpResponse {
  status: number;
  contentType: string | null;
  body: Buffer;
}
/** Server-side HTTP GET (injected in tests: tests never reach the network). */
export type HttpGet = (url: string, opts: { headers?: Record<string, string>; timeoutMs: number; maxBytes: number }) => Promise<HttpResponse>;

export const nodeHttpGet: HttpGet = async (url, { headers, timeoutMs, maxBytes }) => {
  const res = await fetch(url, { headers: { 'user-agent': 'DrayVision-imagery/1.0', ...headers }, signal: AbortSignal.timeout(timeoutMs) });
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error(`response is ${buf.length} bytes (limit ${maxBytes})`);
  return { status: res.status, contentType: res.headers.get('content-type'), body: buf };
};

export function parseJson(res: HttpResponse): unknown {
  try {
    return JSON.parse(res.body.toString('utf8')) as unknown;
  } catch {
    return null;
  }
}

/** Initial compass bearing from a to b, degrees in [0, 360). */
export function bearingDeg(a: LngLat, b: LngLat): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const φ1 = toRad(a.lat);
  const φ2 = toRad(b.lat);
  const Δλ = toRad(b.lng - a.lng);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}
