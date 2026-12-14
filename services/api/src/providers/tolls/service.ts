import { createHash } from 'node:crypto';
import {
  sumsToTotal,
  TollSegmentSchema,
  type CompleteTruckProfile,
  type LineCoordinates,
  type TollProviderInfo,
  type TollSegment,
  type TollUnavailableReason,
  type TransponderNetwork,
} from '@drayvision/shared';
import { BudgetExceededError, meteredCall, RightsDeniedError, type MeteredDeps } from '../../cache/metered.js';
import { decideUse } from '../../rights/registry.js';
import { ProviderNotImplementedError } from '../types.js';
import { TollUnavailableError, type TollProvider } from './types.js';

/** What a provider computed, plus when and under which key — shareable only when rights allow. */
export interface TollCore {
  total: number;
  per_segment: TollSegment[];
  currency: 'USD';
  provider: string;
  transponders_applied: TransponderNetwork[];
  computed_at: string;
  /** Start of the departure bucket the price was computed for. */
  priced_for: string;
  cache_key: string;
}

export type TollOutcome = { ok: true; core: TollCore; cached: boolean } | { ok: false; reason: TollUnavailableReason; message: string };

const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

/** Route geometry identity (coordinates to ~0.1 m). */
export const geometryHash = (g: LineCoordinates): string => sha(g.map(([x, y]) => [Number(x.toFixed(6)), Number(y.toFixed(6))])).slice(0, 24);

/**
 * The parts of a truck profile version that change what a toll costs: axles, weight, height,
 * length, width and the transponders carried. Any edit to them changes the fingerprint (and so
 * the cache key) → a fresh estimate; a rename doesn't. Drivers with identical trucks share it.
 */
export const tollFingerprint = (p: CompleteTruckProfile): string =>
  sha({ h: p.height_m, w: p.weight_kg, l: p.length_m, wd: p.width_m, a: p.axle_count, t: [...new Set(p.transponders.map((t) => t.network))].sort() }).slice(0, 20);

/**
 * Toll estimates with cost discipline (Phase 6):
 *  - computed once at planning time; reused while nothing material changes — the cache key is
 *    (route geometry hash, truck pricing fingerprint, departure bucket);
 *  - priced for the START of the departure bucket, so a reused estimate is honest for it;
 *  - cached / shared ONLY when the source's rights allow (Tollsmart's terms forbid caching,
 *    so every Tollsmart estimate is a fresh call for that one driver);
 *  - every provider call is metered (rights → cache → budget → call → meter);
 *  - any failure (provider down, quota, budget, not configured, rights) is "unavailable" — it
 *    never blocks routing — and a failing provider is not called again until the backoff ends.
 */
export class TollService {
  private downUntil = 0;
  private down: { reason: TollUnavailableReason; message: string } | null = null;

  constructor(
    readonly provider: TollProvider,
    private readonly deps: MeteredDeps,
    private readonly now: () => Date,
  ) {}

  private get cfg() {
    return this.deps.config.tolls;
  }

  bucketStart(departure: Date): Date {
    const b = this.cfg.departureBucketSeconds * 1000;
    return new Date(Math.floor(departure.getTime() / b) * b);
  }

  cacheKey(geometry: LineCoordinates, profile: CompleteTruckProfile, departure: Date): string {
    return `${this.provider.name}:g${geometryHash(geometry)}:p${tollFingerprint(profile)}:b${this.bucketStart(departure).toISOString()}`;
  }

  /** Seconds an estimate may be kept / reused under the source's rights (0 = never). */
  retentionSeconds(): number {
    return decideUse(this.provider.rightsId, this.deps.config.cache.ttlSeconds.tolls, this.deps.config.rights.allowUnverified).cacheTtlSeconds;
  }

  info(): TollProviderInfo {
    return {
      provider: this.provider.name,
      display_name: this.provider.displayName,
      shares: [...this.provider.shares],
      privacy_url: this.provider.privacyUrl,
      server_cache_allowed: this.retentionSeconds() > 0,
    };
  }

  async quote(geometry: LineCoordinates, profile: CompleteTruckProfile, departure: Date): Promise<TollOutcome> {
    const now = this.now();
    if (this.down && now.getTime() < this.downUntil) return { ok: false, ...this.down };
    const key = this.cacheKey(geometry, profile, departure);
    const pricedFor = this.bucketStart(departure);
    try {
      const r = await meteredCall(this.deps, { provider: 'tolls', rightsId: this.provider.rightsId, key }, async (): Promise<TollCore> => {
        const q = await this.provider.estimate(geometry, profile, pricedFor);
        const per_segment = q.per_segment.map((s) => TollSegmentSchema.parse(s));
        if (q.currency !== 'USD' || !(q.total >= 0) || !sumsToTotal(per_segment, q.total)) {
          throw new TollUnavailableError('PROVIDER_DOWN', `${this.provider.name} returned an inconsistent estimate (segments don't add up to the total)`);
        }
        return {
          total: q.total,
          per_segment,
          currency: 'USD',
          provider: q.provider,
          transponders_applied: q.transponders_applied,
          computed_at: this.now().toISOString(),
          priced_for: pricedFor.toISOString(),
          cache_key: key,
        };
      });
      this.down = null;
      return { ok: true, core: r.value, cached: r.cached };
    } catch (e) {
      const out = this.classify(e);
      if (out.reason === 'PROVIDER_DOWN' || out.reason === 'PROVIDER_QUOTA') {
        this.down = out;
        this.downUntil = now.getTime() + 1000 * (out.reason === 'PROVIDER_QUOTA' ? this.cfg.quotaBackoffSeconds : this.cfg.failureBackoffSeconds);
      }
      return { ok: false, ...out };
    }
  }

  private classify(e: unknown): { reason: TollUnavailableReason; message: string } {
    if (e instanceof TollUnavailableError) return { reason: e.reason, message: e.message };
    if (e instanceof BudgetExceededError) return { reason: 'BUDGET', message: 'Monthly toll-estimate budget reached' };
    if (e instanceof RightsDeniedError) return { reason: 'RIGHTS', message: e.message };
    if (e instanceof ProviderNotImplementedError) return { reason: 'NOT_CONFIGURED', message: e.message };
    return { reason: 'PROVIDER_DOWN', message: `${this.provider.name} did not answer` };
  }
}
