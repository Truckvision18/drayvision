import type { CompleteTruckProfile, LineCoordinates, TollSegmentInput, TollUnavailableReason, TransponderNetwork } from '@drayvision/shared';

/**
 * Toll provider abstraction (Phase 6). Route code only ever talks to TollService, which talks to
 * a TollProvider picked by config (`providers.tolls`) from the registry — so a second vendor is
 * a new adapter file + a config value, never a change to routing.
 *
 *   TollProvider.estimate(route_geometry, truck_profile, departure_time) → TollQuote
 *   TollService adds computed_at + cache_key and decides caching (by the source's rights).
 */
export interface TollQuote {
  total: number;
  /** One entry per tolled segment; amounts must sum to `total` (to the cent) or the quote is refused. */
  per_segment: TollSegmentInput[];
  currency: 'USD';
  /** Provider + backend/version label shown to ops, e.g. "tollsmart (osm)". */
  provider: string;
  /** Transponder networks from the profile that pricing applied. */
  transponders_applied: TransponderNetwork[];
}

export interface TollProvider {
  /** Registry id (config value). */
  readonly name: string;
  /** Rights registry id — decides whether we may cache / store its results. */
  readonly rightsId: string;
  /** For the driver-facing disclosure. */
  readonly displayName: string;
  /** What we send the provider with each request (disclosure). */
  readonly shares: readonly string[];
  readonly privacyUrl: string | null;
  estimate(geometry: LineCoordinates, profile: CompleteTruckProfile, departureTime: Date): Promise<TollQuote>;
}

/** A provider-side reason there is no estimate (quota used up, not configured, provider error). */
export class TollUnavailableError extends Error {
  constructor(
    readonly reason: TollUnavailableReason,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}
