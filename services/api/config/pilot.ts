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
    // Phase 13: the env file must say its keys are pilot keys (separate keys per environment).
    'DRAYVISION_KEYS_ENV',
  ],
  budgets: {
    monthlyUsd: { total: 2_500 },
  },
  ops: {
    // Phase 13: daily database backups (30-day retention) from the worker, each one restore-drilled.
    backups: { enabled: true, dir: '/app/var/backups', restoreDrillAfterBackup: true },
    // `docker compose up` starts the API alongside Valhalla, which needs a moment to load its
    // tiles: no alert for that unless it is still down after 3 minutes (/ready is 503 meanwhile).
    readiness: { startupGraceSeconds: 180 },
  },
  rights: { allowUnverified: false },
  // Routes are never validated against an empty restriction dataset outside dev/test.
  safety: { requireRestrictionData: true },
  // Feeds are polled by the separate worker process (Phase 13 compose service), not the API.
  traffic: { pollInProcess: false },
  // Never trust a client-supplied account id outside dev/test.
  auth: { mode: 'token' },
};
