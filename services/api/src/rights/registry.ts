/**
 * Rights registry (Phase 8). The single source of truth for what we may display, cache,
 * proxy, and store from each data source — and how it must be attributed.
 *
 * docs/RIGHTS.md is GENERATED from this file (`npm run rights:doc`); a test fails if it drifts.
 *
 * Every entry starts as "unverified". An entry may only be marked "verified" with a
 * `verifiedAt` date, the person who checked, and a link to the governing terms/contract.
 * Pilot and prod refuse to serve unverified sources (config.rights.allowUnverified=false).
 */
export type RightsStatus = 'unverified' | 'verified' | 'prohibited';

export interface RightsEntry {
  id: string;
  name: string;
  provider: string;
  dataTypes: string[];
  status: RightsStatus;
  mayDisplay: boolean;
  mayCache: boolean;
  /** Upper bound on cache lifetime allowed by the terms; null = no stated limit (config TTL applies). */
  maxCacheTtlSeconds: number | null;
  /** May we serve it through our own API (vs. the client calling the provider)? */
  mayProxy: boolean;
  /** May we store derived data (e.g. computed hazards, aggregates)? */
  mayStoreDerived: boolean;
  attribution: string | null;
  termsUrl: string | null;
  verifiedBy?: string;
  verifiedAt?: string;
  notes: string;
}

export const RIGHTS_REGISTRY_VERSION = '2026-12-02.1';

export const rightsRegistry: readonly RightsEntry[] = [
  {
    id: 'osm',
    name: 'OpenStreetMap data (routing graph, base restrictions)',
    provider: 'OpenStreetMap contributors',
    dataTypes: ['road network', 'tagged restrictions (maxheight, maxweight, hgv)'],
    status: 'unverified',
    mayDisplay: true,
    mayCache: true,
    maxCacheTtlSeconds: null,
    mayProxy: true,
    mayStoreDerived: true,
    attribution: '© OpenStreetMap contributors',
    termsUrl: 'https://www.openstreetmap.org/copyright',
    notes:
      'ODbL 1.0. Share-alike obligations may apply to derived databases we publicly use — confirm with counsel before mixing OSM-derived restrictions with proprietary data.',
  },
  {
    id: 'maptiler',
    name: 'MapTiler vector tiles + styles',
    provider: 'MapTiler',
    dataTypes: ['base map tiles', 'styles', 'glyphs', 'sprites'],
    status: 'unverified',
    mayDisplay: true,
    // Cloud Terms §7 "Server-side Proxy & Caching": no storing / redistributing map content from a
    // server-side cache. Device caching for a single end-user IS allowed (§5).
    mayCache: false,
    maxCacheTtlSeconds: 0,
    // Cloud Terms §6: proxy use only with MapTiler's written approval (+ fees). Pilot/prod refuse to
    // boot in proxy mode until tiles.maptiler.proxyApprovalRef is set.
    mayProxy: false,
    mayStoreDerived: false,
    attribution: '© MapTiler © OpenStreetMap contributors',
    termsUrl: 'https://www.maptiler.com/terms/cloud/',
    notes:
      'Read 2026-11-06 (General Terms + Cloud Terms): attribution must be on screen while the map is shown (§5) and OSM attribution linked to openstreetmap.org/copyright; device cache allowed for one end-user (§5); proxy needs written approval (§6); bulk tile download needs written agreement (§6) — route prefetch is off until bulkDownloadAgreementRef is set; no server-side cache and no redistribution as screenshot/static image (§7) — shared views carry text + attribution only. Needs counsel / a human to confirm before marking verified.',
  },
  {
    id: 'tollsmart',
    name: 'Tollsmart toll estimates (Toll API)',
    provider: 'Tollsmart, LLC',
    dataTypes: ['toll cost estimates'],
    status: 'unverified',
    mayDisplay: true,
    // Developer Terms (developer.tollsmart.com/Terms.php, read 2026-11-30): "You may not cache, store, or
    // export any toll content from the Services" and no redistribution "from a cache". So: no server cache,
    // no cross-driver reuse, no stored estimates. A device may keep its own result (≤ 30 days, one user).
    mayCache: false,
    maxCacheTtlSeconds: 0,
    // Licence: "Make the Services available to end users in connection with their use of your …
    // applications" — our API calls Tollsmart for each driver's request. Confirm with Tollsmart.
    mayProxy: true,
    mayStoreDerived: false,
    attribution: null,
    termsUrl: 'https://developer.tollsmart.com/Terms.php',
    notes:
      'Read 2026-11-30 (Developer Console Terms, Q&A, About): no caching/storing/exporting toll content; no redistribution from a cache or by proxy instead of direct API access; device cache ≤ 30 days, single end user, populated by direct requests; no general toll database; mobile apps must obtain consent before accessing location, disclose that location and usage data are shared with Tollsmart, and allow opting out. Plans auto-renew; 30-day trial per API; prices only in the console. Needs counsel / a signed plan before marking verified — and confirmation that our server-side integration (keys never on devices) satisfies "direct requests".',
  },
  {
    id: 'ny511',
    name: '511NY data feeds (traffic events; camera inventory in Phase 8)',
    provider: 'NYSDOT / 511NY',
    dataTypes: ['traffic events (incidents, closures, roadwork)', 'camera inventory'],
    status: 'unverified',
    mayDisplay: true,
    mayCache: true,
    maxCacheTtlSeconds: null,
    mayProxy: true,
    mayStoreDerived: true,
    attribution: 'powered by 511NY',
    termsUrl: 'https://511ny.org/help',
    notes:
      'Read 2026-11-30 — 511NY Developer Access Agreement (511ny.org "For Developers", updated 2026-09-18): access by request form (reviewed weekly), no fee; data may be redistributed, enhanced, repackaged; the substance of a report may not be altered; the published / last-updated time MUST be displayed wherever the data is presented; the "as is" disclaimer is to be passed on; attribution permitted as "powered by 511NY" with the 511NY logo and a link to 511NY.org (logo assets come from NYSDOT); "511NY" may not be used in our product branding. Developer help: key required; throttling 10 calls / 60 s. Becomes verified once NYSDOT approves our access request. Camera images (Phase 8, read 2026-12-02): the agreement does not mention them and the 511NY FAQ says "Camera images come directly from the operating agency" — so 511NY cameras are LINK_ONLY in the camera registry until NYSDOT (and the operating agency) confirm re-display in writing.',
  },
  {
    id: 'nj511-rss',
    name: '511NJ incident and construction RSS feeds',
    provider: 'NJDOT / 511NJ (TRANSCOM region)',
    dataTypes: ['incidents', 'construction'],
    status: 'unverified',
    mayDisplay: true,
    mayCache: true,
    maxCacheTtlSeconds: null,
    mayProxy: true,
    mayStoreDerived: false,
    attribution: 'Source: 511NJ',
    termsUrl: null,
    notes:
      'Read 2026-11-30: the RSS feeds are public (511nj.org/client/rest/rss/RSSActiveIncidents, RSSActiveConstruction) and the channel says "Copyright 511nj.org". No terms of use for reuse could be found. Treated as NOT cleared for commercial display: pilot/prod refuse it (unverified) until NJDOT confirms reuse terms in writing. Camera imagery is governed by the camera registry (source `njdot`: LINK_ONLY until NJDOT authorizes re-display).',
  },
  {
    id: 'google-imagery',
    name: 'Google street-level / aerial imagery (Know Before You Go previews)',
    provider: 'Google Maps Platform',
    dataTypes: ['street-level imagery', 'static map images'],
    status: 'unverified',
    mayDisplay: true,
    mayCache: false,
    maxCacheTtlSeconds: 0,
    mayProxy: false,
    mayStoreDerived: false,
    attribution: 'Google',
    termsUrl: 'https://cloud.google.com/maps-platform/terms',
    notes:
      'Defaulting to NO caching and NO proxying until terms are reviewed. Google terms historically restrict caching and use alongside non-Google maps — this may block use on a MapLibre base map entirely.',
  },
  {
    id: 'fhwa-nbi',
    name: 'FHWA National Bridge Inventory (state DOT bridge data)',
    provider: 'Federal Highway Administration (data submitted by NYSDOT / NJDOT)',
    dataTypes: ['bridge vertical clearances', 'load posting / closure status'],
    status: 'unverified',
    mayDisplay: true,
    mayCache: true,
    maxCacheTtlSeconds: null,
    mayProxy: true,
    mayStoreDerived: true,
    attribution: 'Source: FHWA National Bridge Inventory',
    termsUrl: 'https://www.fhwa.dot.gov/bridge/nbi/ascii.cfm',
    notes:
      'Read 2026-11-30: the NBI download pages state no licence terms. Before download FHWA shows a 23 U.S.C. §409 notice (data compiled for safety purposes is not subject to discovery or admissible as evidence in damages actions). We use it to validate routes and show drivers the restriction. Confirm commercial-use terms with FHWA (NBTIS support) / counsel before marking verified.',
  },
  {
    id: 'nycdot-low-bridges',
    name: 'NYC DOT Citywide Low Bridges',
    provider: 'NYC Department of Transportation (via NYC Open Data, dataset rn6h-i66u)',
    dataTypes: ['low-clearance bridges on limited-access highways'],
    status: 'unverified',
    mayDisplay: true,
    mayCache: true,
    maxCacheTtlSeconds: null,
    mayProxy: true,
    mayStoreDerived: true,
    attribution: 'Source: NYC DOT',
    termsUrl: 'https://data.cityofnewyork.us/d/rn6h-i66u',
    notes:
      'Read 2026-11-30: the NYC Open Data metadata lists no licence; NYC.gov terms of use could not be fetched from this environment (HTTP 403). Data dated 2009-07-13. Confirm NYC Open Data terms before marking verified.',
  },
  {
    id: 'driver-contributions',
    name: 'Driver-contributed reports (wait times, entrance notes, photos)',
    provider: 'DrayVision users',
    dataTypes: ['wait-time reports', 'entrance notes', 'photos'],
    status: 'unverified',
    mayDisplay: true,
    mayCache: true,
    maxCacheTtlSeconds: null,
    mayProxy: true,
    mayStoreDerived: true,
    attribution: null,
    termsUrl: null,
    notes: 'Requires a contributor licence in our ToS before collection starts (Phase 10). Photos must be screened for faces/plates.',
  },
];

export function getRights(id: string): RightsEntry | undefined {
  return rightsRegistry.find((r) => r.id === id);
}

export interface RightsDecision {
  allowed: boolean;
  reason: string;
  /** Effective cache TTL after applying the rights ceiling; 0 = do not cache. */
  cacheTtlSeconds: number;
}

/** Combine the configured TTL with what the rights entry permits. */
export function decideUse(id: string, configuredTtlSeconds: number, allowUnverified: boolean): RightsDecision {
  const entry = getRights(id);
  if (!entry) return { allowed: false, reason: `no rights entry for "${id}"`, cacheTtlSeconds: 0 };
  if (entry.status === 'prohibited') return { allowed: false, reason: `${id} is prohibited`, cacheTtlSeconds: 0 };
  if (entry.status === 'unverified' && !allowUnverified) {
    return { allowed: false, reason: `${id} rights are unverified and this environment requires verified rights`, cacheTtlSeconds: 0 };
  }
  if (!entry.mayDisplay) return { allowed: false, reason: `${id} may not be displayed`, cacheTtlSeconds: 0 };
  const ceiling = entry.maxCacheTtlSeconds ?? Number.POSITIVE_INFINITY;
  const ttl = entry.mayCache ? Math.min(configuredTtlSeconds, ceiling) : 0;
  return { allowed: true, reason: entry.status, cacheTtlSeconds: ttl };
}
