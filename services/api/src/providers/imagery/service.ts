import { haversineM, type LngLat, type StreetImage, type StreetLevel } from '@drayvision/shared';
import type { AppConfig } from '../../../config/index.js';
import { FeaturePausedError, meteredCall, stableKey, type MeteredDeps } from '../../cache/metered.js';
import { HttpError } from '../../errors.js';
import type { BinaryResource } from '../types.js';
import type { ImageryProvider, ImageryProviders, StreetLevelImage } from './types.js';

const DAY_MS = 86_400_000;

export const STREET_LEVEL_MESSAGES = {
  NO_COVERAGE: 'No street-level imagery near this entrance yet.',
  UNAVAILABLE: 'Street-level imagery is unavailable right now.',
} as const;

/**
 * Street-level imagery for a navigation target, Mapillary first.
 *
 *  1. Ask the primary adapter (Mapillary) for images within the search radius.
 *  2. Only when it ANSWERS with no suitable image — none dated, none within the radius — ask the
 *     fallback (Google Street View Static). A primary that fails (error, rights, budget) does not
 *     trigger a paid fallback call: the section says imagery is unavailable instead.
 *  3. Every adapter call goes through meteredCall (rights → cache → budget → call → meter).
 *  4. Phase 13: once the monthly budget reaches the first degradation step
 *     (STREET_VIEW_FALLBACK_OFF), the fallback is not asked at all and its images are refused;
 *     the primary (Mapillary, free) keeps working.
 *
 * A suitable image has a capture date and was taken within the search radius. Old or distant
 * images stay suitable but are labelled (age / proximity) and always show their capture date.
 */
export class StreetLevelImagery {
  constructor(
    private readonly providers: ImageryProviders,
    private readonly deps: MeteredDeps,
    private readonly now: () => Date,
  ) {}

  private get cfg(): AppConfig['imagery'] {
    return this.deps.config.imagery;
  }

  private suitable(target: LngLat, imgs: StreetLevelImage[]): StreetLevelImage[] {
    return imgs.filter((i) => i.captured_at !== null && !Number.isNaN(Date.parse(i.captured_at)) && haversineM(i.location, target) <= this.cfg.searchRadiusM);
  }

  private async search(p: ImageryProvider, target: LngLat): Promise<StreetLevelImage[]> {
    const key = stableKey({ op: 'street-search', p: p.name, lng: target.lng.toFixed(6), lat: target.lat.toFixed(6), r: this.cfg.searchRadiusM });
    const r = await meteredCall(this.deps, { provider: p.searchMeter, rightsId: p.rightsId, key }, () => p.getStreetLevel(target, this.cfg.searchRadiusM));
    return r.value;
  }

  private toApi(p: ImageryProvider, target: LngLat, i: StreetLevelImage): StreetImage {
    const capturedMs = Date.parse(i.captured_at!);
    const distance = haversineM(i.location, target);
    const heading = i.heading_deg === null ? null : ((i.heading_deg % 360) + 360) % 360;
    const q = heading === null ? '' : `?heading=${Math.round(heading) % 360}`;
    return {
      id: i.id,
      provider: p.name,
      image_path: `/imagery/street/${p.name}/${encodeURIComponent(i.id)}${q}`,
      location: i.location,
      distance_m: Math.round(distance),
      heading_deg: heading,
      captured_at: new Date(capturedMs).toISOString(),
      captured_precision: i.captured_precision,
      age: this.now().getTime() - capturedMs > this.cfg.oldAfterDays * DAY_MS ? 'OLD' : 'RECENT',
      proximity: distance > this.cfg.nearM ? 'DISTANT' : 'NEAR',
      attribution: {
        text: i.attribution.text,
        link_url: i.attribution.link_url,
        creator: i.attribution.creator,
        license: i.license?.name ?? null,
        license_url: i.license?.url ?? null,
      },
      display: p.name === 'google' ? 'OWN_SCREEN_ONLY' : 'INLINE',
    };
  }

  async near(target: LngLat): Promise<StreetLevel> {
    const { primary, fallback } = this.providers;
    let found: StreetLevelImage[];
    try {
      found = this.suitable(target, await this.search(primary, target));
    } catch {
      return { status: 'UNAVAILABLE', provider: null, fallback_used: false, images: [], message: STREET_LEVEL_MESSAGES.UNAVAILABLE };
    }
    if (found.length > 0) {
      const images = found.slice(0, this.cfg.maxImages).map((i) => this.toApi(primary, target, i));
      return { status: 'OK', provider: primary.name, fallback_used: false, images, message: null };
    }
    if (!fallback) return { status: 'NO_COVERAGE', provider: null, fallback_used: false, images: [], message: STREET_LEVEL_MESSAGES.NO_COVERAGE };
    // Budget ladder step 1: no fallback while it's paused. We didn't look, so we don't claim "no coverage".
    if (this.fallbackPaused(fallback)) return { status: 'UNAVAILABLE', provider: null, fallback_used: false, images: [], message: STREET_LEVEL_MESSAGES.UNAVAILABLE };
    try {
      const fb = this.suitable(target, await this.search(fallback, target));
      if (fb.length === 0) return { status: 'NO_COVERAGE', provider: null, fallback_used: true, images: [], message: STREET_LEVEL_MESSAGES.NO_COVERAGE };
      const images = fb.slice(0, this.cfg.maxImages).map((i) => this.toApi(fallback, target, i));
      return { status: 'OK', provider: fallback.name, fallback_used: true, images, message: null };
    } catch {
      return { status: 'UNAVAILABLE', provider: null, fallback_used: true, images: [], message: STREET_LEVEL_MESSAGES.UNAVAILABLE };
    }
  }

  /** Is this the fallback, paused by the budget ladder (Phase 13)? */
  private fallbackPaused(p: ImageryProvider): boolean {
    return p === this.providers.fallback && this.deps.meter.isDegraded('STREET_VIEW_FALLBACK_OFF');
  }

  /** The adapter serving `/imagery/street/:provider/:id`, or null when none by that name is configured. */
  adapter(name: string): ImageryProvider | null {
    const { primary, fallback } = this.providers;
    if (primary.name === name) return primary;
    if (fallback?.name === name) return fallback;
    return null;
  }

  /**
   * Image bytes for one image, metered. Cached only where the source's rights allow it
   * (Mapillary: yes; Google: never — `cacheable` false means the response must be `no-store`).
   */
  async image(name: string, id: string, headingDeg: number | null): Promise<{ resource: BinaryResource; cacheable: boolean }> {
    const p = this.adapter(name);
    if (!p) throw new HttpError(404, 'NOT_FOUND', `No street-level imagery provider "${name}" is configured`);
    if (p.name === 'google') {
      const env = this.deps.config.environment;
      if ((env === 'pilot' || env === 'prod') && !this.cfg.google.proxyApprovalRef) {
        throw new HttpError(
          451,
          'RIGHTS_DENIED',
          'Serving Google Street View images through our API needs Google’s written confirmation (imagery.google.proxyApprovalRef): their terms forbid storing or rehosting content.',
        );
      }
    }
    if (this.fallbackPaused(p)) throw new FeaturePausedError('Backup street-level imagery is paused for the rest of the month.');
    const key = stableKey({ op: 'street-image', p: p.name, id, h: headingDeg });
    let cacheable = false;
    const r = await meteredCall(this.deps, { provider: p.imageMeter, rightsId: p.rightsId, key }, async () => {
      const img = await p.fetchImage(id, { headingDeg });
      return { contentType: img.contentType, b64: img.body.toString('base64') };
    });
    cacheable = p.name !== 'google' && this.deps.config.cache.ttlSeconds[p.imageMeter] > 0;
    return { resource: { contentType: r.value.contentType, body: Buffer.from(r.value.b64, 'base64') }, cacheable };
  }
}
