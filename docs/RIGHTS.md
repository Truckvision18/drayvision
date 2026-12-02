# DrayVision data rights

<!-- GENERATED FILE — do not edit by hand. Source: services/api/src/rights/registry.ts -->
<!-- Regenerate with: npm run rights:doc -->

Registry version: `2026-11-30.3`

What we may display, cache, proxy and store from each source, and how it must be attributed.
Pilot and prod refuse to serve any source whose status is not `verified`.

| Source | Status | Display | Cache (max TTL) | Proxy | Store derived | Attribution |
|---|---|---|---|---|---|---|
| `osm` OpenStreetMap data (routing graph, base restrictions) | **unverified** | yes | yes (config TTL) | yes | yes | © OpenStreetMap contributors |
| `maptiler` MapTiler vector tiles + styles | **unverified** | yes | no | no | no | © MapTiler © OpenStreetMap contributors |
| `tollsmart` Tollsmart toll estimates (Toll API) | **unverified** | yes | no | yes | no | — |
| `ny511` 511NY data feeds (traffic events; camera inventory in Phase 8) | **unverified** | yes | yes (config TTL) | yes | yes | powered by 511NY |
| `nj511-rss` 511NJ incident and construction RSS feeds | **unverified** | yes | yes (config TTL) | yes | no | Source: 511NJ |
| `google-imagery` Google street-level / aerial imagery (Know Before You Go previews) | **unverified** | yes | no | no | no | Google |
| `fhwa-nbi` FHWA National Bridge Inventory (state DOT bridge data) | **unverified** | yes | yes (config TTL) | yes | yes | Source: FHWA National Bridge Inventory |
| `nycdot-low-bridges` NYC DOT Citywide Low Bridges | **unverified** | yes | yes (config TTL) | yes | yes | Source: NYC DOT |
| `driver-contributions` Driver-contributed reports (wait times, entrance notes, photos) | **unverified** | yes | yes (config TTL) | yes | yes | — |

## Details

### OpenStreetMap data (routing graph, base restrictions) (`osm`)

- Provider: OpenStreetMap contributors
- Data: road network; tagged restrictions (maxheight, maxweight, hgv)
- Terms: https://www.openstreetmap.org/copyright
- Verified: not verified
- Notes: ODbL 1.0. Share-alike obligations may apply to derived databases we publicly use — confirm with counsel before mixing OSM-derived restrictions with proprietary data.

### MapTiler vector tiles + styles (`maptiler`)

- Provider: MapTiler
- Data: base map tiles; styles; glyphs; sprites
- Terms: https://www.maptiler.com/terms/cloud/
- Verified: not verified
- Notes: Read 2026-11-06 (General Terms + Cloud Terms): attribution must be on screen while the map is shown (§5) and OSM attribution linked to openstreetmap.org/copyright; device cache allowed for one end-user (§5); proxy needs written approval (§6); bulk tile download needs written agreement (§6) — route prefetch is off until bulkDownloadAgreementRef is set; no server-side cache and no redistribution as screenshot/static image (§7) — shared views carry text + attribution only. Needs counsel / a human to confirm before marking verified.

### Tollsmart toll estimates (Toll API) (`tollsmart`)

- Provider: Tollsmart, LLC
- Data: toll cost estimates
- Terms: https://developer.tollsmart.com/Terms.php
- Verified: not verified
- Notes: Read 2026-11-30 (Developer Console Terms, Q&A, About): no caching/storing/exporting toll content; no redistribution from a cache or by proxy instead of direct API access; device cache ≤ 30 days, single end user, populated by direct requests; no general toll database; mobile apps must obtain consent before accessing location, disclose that location and usage data are shared with Tollsmart, and allow opting out. Plans auto-renew; 30-day trial per API; prices only in the console. Needs counsel / a signed plan before marking verified — and confirmation that our server-side integration (keys never on devices) satisfies "direct requests".

### 511NY data feeds (traffic events; camera inventory in Phase 8) (`ny511`)

- Provider: NYSDOT / 511NY
- Data: traffic events (incidents, closures, roadwork); camera inventory
- Terms: https://511ny.org/help
- Verified: not verified
- Notes: Read 2026-11-30 — 511NY Developer Access Agreement (511ny.org "For Developers", updated 2026-09-18): access by request form (reviewed weekly), no fee; data may be redistributed, enhanced, repackaged; the substance of a report may not be altered; the published / last-updated time MUST be displayed wherever the data is presented; the "as is" disclaimer is to be passed on; attribution permitted as "powered by 511NY" with the 511NY logo and a link to 511NY.org (logo assets come from NYSDOT); "511NY" may not be used in our product branding. Developer help: key required; throttling 10 calls / 60 s. Becomes verified once NYSDOT approves our access request. Camera image re-display terms are a Phase 8 question.

### 511NJ incident and construction RSS feeds (`nj511-rss`)

- Provider: NJDOT / 511NJ (TRANSCOM region)
- Data: incidents; construction
- Terms: not yet located
- Verified: not verified
- Notes: Read 2026-11-30: the RSS feeds are public (511nj.org/client/rest/rss/RSSActiveIncidents, RSSActiveConstruction) and the channel says "Copyright 511nj.org". No terms of use for reuse could be found. Treated as NOT cleared for commercial display: pilot/prod refuse it (unverified) until NJDOT confirms reuse terms in writing. Camera imagery is separate (Phase 8).

### Google street-level / aerial imagery (Know Before You Go previews) (`google-imagery`)

- Provider: Google Maps Platform
- Data: street-level imagery; static map images
- Terms: https://cloud.google.com/maps-platform/terms
- Verified: not verified
- Notes: Defaulting to NO caching and NO proxying until terms are reviewed. Google terms historically restrict caching and use alongside non-Google maps — this may block use on a MapLibre base map entirely.

### FHWA National Bridge Inventory (state DOT bridge data) (`fhwa-nbi`)

- Provider: Federal Highway Administration (data submitted by NYSDOT / NJDOT)
- Data: bridge vertical clearances; load posting / closure status
- Terms: https://www.fhwa.dot.gov/bridge/nbi/ascii.cfm
- Verified: not verified
- Notes: Read 2026-11-30: the NBI download pages state no licence terms. Before download FHWA shows a 23 U.S.C. §409 notice (data compiled for safety purposes is not subject to discovery or admissible as evidence in damages actions). We use it to validate routes and show drivers the restriction. Confirm commercial-use terms with FHWA (NBTIS support) / counsel before marking verified.

### NYC DOT Citywide Low Bridges (`nycdot-low-bridges`)

- Provider: NYC Department of Transportation (via NYC Open Data, dataset rn6h-i66u)
- Data: low-clearance bridges on limited-access highways
- Terms: https://data.cityofnewyork.us/d/rn6h-i66u
- Verified: not verified
- Notes: Read 2026-11-30: the NYC Open Data metadata lists no licence; NYC.gov terms of use could not be fetched from this environment (HTTP 403). Data dated 2009-07-13. Confirm NYC Open Data terms before marking verified.

### Driver-contributed reports (wait times, entrance notes, photos) (`driver-contributions`)

- Provider: DrayVision users
- Data: wait-time reports; entrance notes; photos
- Terms: not yet located
- Verified: not verified
- Notes: Requires a contributor licence in our ToS before collection starts (Phase 10). Photos must be screened for faces/plates.
