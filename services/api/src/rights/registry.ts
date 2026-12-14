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

export const RIGHTS_REGISTRY_VERSION = '2026-12-06.3';

export const rightsRegistry: readonly RightsEntry[] = [
  {
    id: 'osm',
    name: 'OpenStreetMap data (routing graph, base restrictions)',
    provider: 'OpenStreetMap contributors',
    dataTypes: ['road network', 'tagged restrictions (maxheight, maxweight, hgv)', 'service places (truck fuel, parking, repair, tires) for the Phase 12 directory'],
    status: 'unverified',
    mayDisplay: true,
    mayCache: true,
    maxCacheTtlSeconds: null,
    mayProxy: true,
    mayStoreDerived: true,
    attribution: '© OpenStreetMap contributors',
    termsUrl: 'https://www.openstreetmap.org/copyright',
    notes:
      'ODbL 1.0. Share-alike obligations may apply to derived databases we publicly use — confirm with counsel before mixing OSM-derived restrictions with proprietary data. Phase 12: directory results drawn from OSM places are shown with "© OpenStreetMap contributors"; the imported place file (data/services/places.json) is a derived database — confirm with counsel whether serving it counts as publicly using it before pilot.',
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
      'Read 2026-11-06 (General Terms + Cloud Terms): attribution must be on screen while the map is shown (§5) and OSM attribution linked to openstreetmap.org/copyright; device cache allowed for one end-user (§5); proxy needs written approval (§6); bulk tile download needs written agreement (§6) — route prefetch is off until bulkDownloadAgreementRef is set; no server-side cache and no redistribution as screenshot/static image (§7) — shared views carry text + attribution only. Needs counsel / a human to confirm before marking verified. Phase 9 (read 2026-12-06): the aerial preview uses MapTiler "Satellite Hybrid" (map id hybrid-v4, linked from maptiler.com/maps) through the same delivery path; satellite tiles are raster (weight 4 per 512 px tile); the pricing page does not state whether satellite is included on Flex — confirm with MapTiler; the copyright page credits the satellite imagery sources, which the style\'s attribution carries.',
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
    id: 'mapillary',
    name: 'Mapillary street-level imagery (destination previews, default adapter)',
    provider: 'Mapillary (Meta)',
    dataTypes: ['street-level images (thumbnails)', 'image metadata (capture time, position, creator)'],
    status: 'unverified',
    mayDisplay: true,
    mayCache: true,
    // Config TTL 1 day, so a creator's deletion or a privacy re-blur reaches drivers within a day.
    maxCacheTtlSeconds: 86_400,
    // Terms §11 covers "downloading individual images and serving them from your own servers" —
    // with the Mapillary logo and a link back (see attribution / notes).
    mayProxy: true,
    mayStoreDerived: false,
    attribution: '© Mapillary · photo by <creator> · CC BY-SA (link: mapillary.com)',
    termsUrl: 'https://www.mapillary.com/terms',
    notes:
      'Read 2026-12-06 — Terms (effective 2024-02-15): user content is licensed CC BY-SA unless Mapillary indicates otherwise (some datasets CC BY-NC-SA); apps must register for a client_id and "materially supplement" Mapillary (not merely redistribute); serving downloaded images from our own servers requires visibly displaying the Mapillary LOGO and linking to the Mapillary homepage or the image page; §12 commercial use is limited to (i) developing products / services / applications and (ii) services for clients — and requires safeguards against re-identifying or un-blurring people or plates, plus incident notice to Meta. API v4 docs (changelog to 2026-12-04): OAuth client token, radius search ≤ 50 m, limit ≤ 50; search 10,000/min, entity 60,000/min per app; no fee stated. We show the creator, "CC BY-SA" and a link with every image (enforced by test). Before marking verified: add the official Mapillary logo asset to the app (text attribution until then) and have counsel confirm our use fits §12.',
  },
  {
    id: 'google-imagery',
    name: 'Google Street View Static images (destination previews, FALLBACK only)',
    provider: 'Google Maps Platform',
    dataTypes: ['street-level images (Street View Static)', 'panorama metadata'],
    status: 'unverified',
    mayDisplay: true,
    // Policies: "pre-fetching, indexing, storing, or caching is generally prohibited, except for place IDs
    // and panorama IDs" (Terms §3.2.3(a)(b); Service Specific Terms allow caching pano_ID).
    mayCache: false,
    maxCacheTtlSeconds: 0,
    // Keys never ship on devices, so the image is fetched by our API and passed through (never stored).
    // Whether that pass-through counts as "rehosting" (§3.2.3(a)(i)) is NOT confirmed: pilot/prod refuse
    // the Google fallback until imagery.google.proxyApprovalRef holds Google's written confirmation.
    mayProxy: false,
    mayStoreDerived: false,
    attribution: 'Google Maps',
    termsUrl: 'https://cloud.google.com/maps-platform/terms',
    notes:
      'Read 2026-12-06 (developers.google.com Street View Static docs + policies, updated 2026-11-19; Maps Platform Terms; Service Specific Terms): pay-as-you-go per panorama, key (or OAuth) + billing on every request, 30,000 queries/min, images ≤ 640×640, signature recommended; metadata requests are free and unlimited; no caching except panorama IDs; show the "Google Maps" logo or text (sans-serif, 12–16sp, not wrapped/localised) with the image when it is not on a Google map; §3.2.3(e)(ii): Street View imagery and a NON-Google map may not be on the same screen — our maps are MapLibre/MapTiler, so Google images open only on their own map-free screen (flag for counsel); apps need a public Terms of Use and Privacy Policy. Fallback only: called when Mapillary answers with no suitable image; every call metered; bytes served `no-store`.',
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
    name: 'Driver-contributed reports (wait times, gate taps, opt-in trip positions, entrance notes, photos)',
    provider: 'DrayVision users',
    dataTypes: ['wait-time reports', 'gate arrived / cleared taps', 'wait corrections', 'opt-in port trip positions (zone only)', 'entrance notes', 'photos'],
    status: 'unverified',
    mayDisplay: true,
    mayCache: true,
    maxCacheTtlSeconds: null,
    mayProxy: true,
    mayStoreDerived: true,
    attribution: null,
    termsUrl: null,
    notes:
      'Requires a contributor licence in our Terms before collection starts: until then pilot/prod refuse collection and display (451). Phase 10 built the safeguards: faces and plates are blurred before anything is public (uploads refused until a detector is chosen), all photo metadata is stripped, unblurred originals are deleted unless a documented moderation need keeps them to a deletion date, and nothing is public until a moderator or independent drivers verify it. Phase 11 (port waits): reports and gate taps are kept without the account (anonymous observation, time rounded to 5 min); GPS is per-trip opt-in with explicit consent, only positions within the zone around the gate are accepted, only the computed gate wait is kept anonymously, and raw sessions / positions / unpaired taps are deleted after ports.tracking.rawRetentionDays (default 30). No individual trace is ever returned, shown to other drivers, sold, or shared with advertisers (they get aggregate port-area placement only). GPS gate times count only once ports.waits.minGpsTrips (3) trips are in the window.',
  },
  {
    id: 'advertiser-listings',
    name: 'Sponsored listings supplied by advertisers (business info, location, declared truck attributes)',
    provider: 'Each advertiser',
    dataTypes: ['business name, address, phone, website link', 'location', 'advertiser-declared truck attributes'],
    status: 'unverified',
    mayDisplay: true,
    mayCache: true,
    maxCacheTtlSeconds: null,
    mayProxy: true,
    mayStoreDerived: true,
    attribution: null,
    termsUrl: null,
    notes:
      'Phase 12. Display rights come from the advertising agreement, which does not exist yet: until counsel approves the agreement template (advertiser grants display of what they submit, confirms the claims are theirs, accepts the "Sponsored" label, context rules and aggregate-only reporting), pilot/prod serve no sponsored content. Declared truck attributes are shown as "Advertiser says" until DrayVision verifies them. Advertisers never receive driver-level or location data.',
  },
  {
    id: 'terminal-status-pages',
    name: 'NY/NJ terminal operators’ own status / gate pages',
    provider: 'Each terminal operator',
    dataTypes: ['gate status', 'gate hours', 'advisories'],
    status: 'unverified',
    mayDisplay: false,
    mayCache: false,
    maxCacheTtlSeconds: 0,
    mayProxy: false,
    mayStoreDerived: false,
    attribution: null,
    termsUrl: null,
    notes:
      'LINK_ONLY. No terminal’s terms of use have been checked, so the app only links to each terminal’s own page (status_link in data/ports/terminals.json) and never shows, caches or parses its content; ports.statusProvider stays "none". Gate hours and moves in the directory are entered by a person from the terminal’s published information, with source and last-verified date. Before any terminal feed is shown in the app: get that terminal’s written permission or verified terms, record them here, and mark the entry verified.',
  },
];

/**
 * Phase 13 readiness: the registry is internally consistent — unique ids, a known status, and no
 * entry marked verified without who checked, when, and the governing terms. Returns the problems.
 */
export function validateRightsRegistry(entries: readonly RightsEntry[] = rightsRegistry): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const e of entries) {
    if (ids.has(e.id)) problems.push(`duplicate rights entry "${e.id}"`);
    ids.add(e.id);
    if (!['unverified', 'verified', 'prohibited'].includes(e.status)) problems.push(`"${e.id}" has unknown status "${String(e.status)}"`);
    if (e.status === 'verified' && (!e.verifiedAt || !e.verifiedBy || !e.termsUrl)) problems.push(`"${e.id}" is marked verified without verifiedAt, verifiedBy and termsUrl`);
    if (e.maxCacheTtlSeconds !== null && e.maxCacheTtlSeconds < 0) problems.push(`"${e.id}" has a negative cache TTL`);
  }
  if (entries.length === 0) problems.push('the rights registry is empty');
  return problems;
}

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
