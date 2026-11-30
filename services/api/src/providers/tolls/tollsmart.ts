import { TollUnavailableError, type TollProvider } from './types.js';

/**
 * Tollsmart adapter — the first live toll provider (Phase 6).
 *
 * Verified 2026-11-30 from tollsmart.com and developer.tollsmart.com (public pages):
 *  - Plans: Google-backed and OSM-backed APIs, each with its own 30-day free trial; the trial
 *    allowance, tier prices and extra-query rate are shown only in the Developer Console.
 *    Accounts need a registration token requested from Tollsmart; API documentation is a PDF
 *    downloaded from the console after sign-in (one per backend).
 *  - Billing: one HTTPS request = one API call (tiered plans). Google pay-as-you-go: an
 *    origin + destination request is 2 geocodes + 1 toll calculation = 3 usage units; OSM is
 *    1 unit per call. At the allowance the default is to STOP access until the next period.
 *  - Vehicles up to nine axles (vehicle + trailer characteristics); transponder accounts can be
 *    supplied and eligible discounts appear in `personalized_value`; `departure time` affects
 *    time-of-day pricing; responses carry `distance_meters` / `duration_seconds`.
 *  - A planned route is priced from origin, destination and optional waypoints (the backend's
 *    routing endpoint); the Google API also accepts a `supplied_route` for an existing detailed
 *    Google route — "matching a third-party route does not guarantee compatibility". Recorded
 *    trips use OSM map matching at /TollsAPI/osm/map_matching (≤ 1,000 points, ≤ 1,000 km,
 *    gaps ≤ 50 km, ≥ 600 m).
 *  - Errors carry `error.code`, `error.retryable`, `error.request_id`; OSM_EMPTY_RESPONSE
 *    (HTTP 502) is an error, NOT "no tolls" — a toll-free route returns a non-empty result with
 *    zero totals. NOT_READY = a timing/concurrency gate. Ticketed roads: `on_ticketed_road`
 *    marks a partial journey; a missing/zero entry or exit price is not "free".
 *  - Terms: no caching, storing or exporting toll content; no redistribution from a cache;
 *    device cache ≤ 30 days for a single end user; mobile apps must disclose that location and
 *    usage data are shared with Tollsmart and let users opt out (see the rights registry).
 *
 * NOT IMPLEMENTED: the request/response format for a planned route lives in the console PDF,
 * which we don't have. We do not guess vendor endpoints or fields, so `estimate` reports
 * "toll estimate unavailable" (NOT_CONFIGURED) — routing is never blocked by it. To finish:
 * request a registration token, pick the backend (OSM: 1 unit/call, truck-aware routing; or
 * Google: supplied_route), download its PDF, and implement `estimate` + the response mapping
 * below against it — the provider contract suite (test/toll-provider.contract.ts) must pass.
 */
export class TollsmartTolls implements TollProvider {
  readonly name = 'tollsmart';
  readonly rightsId = 'tollsmart';
  readonly displayName = 'Tollsmart';
  readonly shares = ['planned route (start, destination and path)', 'departure time', 'truck axles, weight, height and trailer details', 'transponders you carry'];
  readonly privacyUrl = 'https://www.tollsmart.com/privacy-policy/';

  constructor(env: NodeJS.ProcessEnv) {
    if (!env.TOLLSMART_API_KEY) throw new Error('TOLLSMART_API_KEY is required for providers.tolls = tollsmart');
    if (!env.TOLLSMART_BASE_URL) throw new Error('TOLLSMART_BASE_URL is required for providers.tolls = tollsmart');
  }

  async estimate(): Promise<never> {
    throw new TollUnavailableError(
      'NOT_CONFIGURED',
      'Tollsmart integration awaits its API documentation (Developer Console PDF); toll estimates are off until it is implemented.',
    );
  }
}

/**
 * Map a Tollsmart error response to "unavailable", using only the documented fields
 * (`error.code`, `error.retryable`, `error.request_id`). Quota exhaustion is recognised by
 * HTTP 429 or a code containing QUOTA/LIMIT — confirm the exact codes against the PDF.
 */
export function tollsmartError(httpStatus: number, body: unknown): TollUnavailableError {
  const err = (body as { error?: { code?: unknown; retryable?: unknown; request_id?: unknown } } | null)?.error ?? {};
  const code = typeof err.code === 'string' ? err.code : `HTTP_${httpStatus}`;
  const requestId = typeof err.request_id === 'string' ? ` (request ${err.request_id})` : '';
  const retryable = err.retryable === true;
  if (httpStatus === 429 || /QUOTA|LIMIT/i.test(code)) {
    return new TollUnavailableError('PROVIDER_QUOTA', `Tollsmart usage allowance reached: ${code}${requestId}`, false);
  }
  return new TollUnavailableError('PROVIDER_DOWN', `Tollsmart error ${code}${requestId}`, retryable);
}
