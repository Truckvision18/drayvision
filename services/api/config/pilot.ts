import type { AppConfig, DeepPartial } from './types.js';

/**
 * Pilot. The total budget is the TOP of the preliminary planning range ($500–$2,500/month
 * combined mapping + hosting + data + monitoring) from docs/COSTS.md. It is a guard rail, not a
 * quote; replace with metered actuals from Phase 13 before scaling.
 */
export const pilot: DeepPartial<AppConfig> = {
  providers: {
    tolls: 'tollsmart',
    imagery: 'mapillary',
    // Google Street View fallback stays OFF until Google confirms in writing that serving its images
    // through our API is allowed (keys never ship on devices) — set imagery.google.proxyApprovalRef
    // and GOOGLE_MAPS_API_KEY, then 'google'. See docs/RIGHTS.md (google-imagery).
    imageryFallback: 'none',
  },
  requiredEnv: [
    'DATABASE_URL',
    'REDIS_URL',
    'VALHALLA_URL',
    'TOLLSMART_API_KEY',
    'TOLLSMART_BASE_URL',
    'MAPILLARY_ACCESS_TOKEN',
    'NY511_API_KEY',
    'METRICS_PSEUDONYM_KEY',
  ],
  budgets: {
    monthlyUsd: { total: 2_500 },
  },
  rights: { allowUnverified: false },
  // Routes are never validated against an empty restriction dataset outside dev/test.
  safety: { requireRestrictionData: true },
  // Feeds are polled by the separate worker process (Phase 13 compose service), not the API.
  traffic: { pollInProcess: false },
  // Never trust a client-supplied account id outside dev/test.
  auth: { mode: 'token' },
};
