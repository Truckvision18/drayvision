# DrayVision data rights

<!-- GENERATED FILE — do not edit by hand. Source: services/api/src/rights/registry.ts -->
<!-- Regenerate with: npm run rights:doc -->

Registry version: `2026-12-06.3`

What we may display, cache, proxy and store from each source, and how it must be attributed.
Pilot and prod refuse to serve any source whose status is not `verified`.

| Source | Status | Display | Cache (max TTL) | Proxy | Store derived | Attribution |
|---|---|---|---|---|---|---|
| `osm` OpenStreetMap data (routing graph, base restrictions) | **unverified** | yes | yes (config TTL) | yes | yes | © OpenStreetMap contributors |
| `maptiler` MapTiler vector tiles + styles | **unverified** | yes | no | no | no | © MapTiler © OpenStreetMap contributors |
| `tollsmart` Tollsmart toll estimates (Toll API) | **unverified** | yes | no | yes | no | — |
| `ny511` 511NY data feeds (traffic events; camera inventory in Phase 8) | **unverified** | yes | yes (config TTL) | yes | yes | powered by 511NY |
| `nj511-rss` 511NJ incident and construction RSS feeds | **unverified** | yes | yes (config TTL) | yes | no | Source: 511NJ |
| `mapillary` Mapillary street-level imagery (destination previews, default adapter) | **unverified** | yes | yes (≤ 86400s) | yes | no | © Mapillary · photo by <creator> · CC BY-SA (link: mapillary.com) |
| `google-imagery` Google Street View Static images (destination previews, FALLBACK only) | **unverified** | yes | no | no | no | Google Maps |
| `fhwa-nbi` FHWA National Bridge Inventory (state DOT bridge data) | **unverified** | yes | yes (config TTL) | yes | yes | Source: FHWA National Bridge Inventory |
| `nycdot-low-bridges` NYC DOT Citywide Low Bridges | **unverified** | yes | yes (config TTL) | yes | yes | Source: NYC DOT |
| `driver-contributions` Driver-contributed reports (wait times, gate taps, opt-in trip positions, entrance notes, photos) | **unverified** | yes | yes (config TTL) | yes | yes | — |
| `advertiser-listings` Sponsored listings supplied by advertisers (business info, location, declared truck attributes) | **unverified** | yes | yes (config TTL) | yes | yes | — |
| `terminal-status-pages` NY/NJ terminal operators’ own status / gate pages | **unverified** | no | no | no | no | — |

## Details

### OpenStreetMap data (routing graph, base restrictions) (`osm`)

- Provider: OpenStreetMap contributors
- Data: road network; tagged restrictions (maxheight, maxweight, hgv); service places (truck fuel, parking, repair, tires) for the Phase 12 directory
- Terms: https://www.openstreetmap.org/copyright
- Verified: not verified
- Notes: ODbL 1.0. Share-alike obligations may apply to derived databases we publicly use — confirm with counsel before mixing OSM-derived restrictions with proprietary data. Phase 12: directory results drawn from OSM places are shown with "© OpenStreetMap contributors"; the imported place file (data/services/places.json) is a derived database — confirm with counsel whether serving it counts as publicly using it before pilot.

### MapTiler vector tiles + styles (`maptiler`)

- Provider: MapTiler
- Data: base map tiles; styles; glyphs; sprites
- Terms: https://www.maptiler.com/terms/cloud/
- Verified: not verified
- Notes: Read 2026-11-06 (General Terms + Cloud Terms): attribution must be on screen while the map is shown (§5) and OSM attribution linked to openstreetmap.org/copyright; device cache allowed for one end-user (§5); proxy needs written approval (§6); bulk tile download needs written agreement (§6) — route prefetch is off until bulkDownloadAgreementRef is set; no server-side cache and no redistribution as screenshot/static image (§7) — shared views carry text + attribution only. Needs counsel / a human to confirm before marking verified. Phase 9 (read 2026-12-06): the aerial preview uses MapTiler "Satellite Hybrid" (map id hybrid-v4, linked from maptiler.com/maps) through the same delivery path; satellite tiles are raster (weight 4 per 512 px tile); the pricing page does not state whether satellite is included on Flex — confirm with MapTiler; the copyright page credits the satellite imagery sources, which the style's attribution carries.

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
- Notes: Read 2026-11-30 — 511NY Developer Access Agreement (511ny.org "For Developers", updated 2026-09-18): access by request form (reviewed weekly), no fee; data may be redistributed, enhanced, repackaged; the substance of a report may not be altered; the published / last-updated time MUST be displayed wherever the data is presented; the "as is" disclaimer is to be passed on; attribution permitted as "powered by 511NY" with the 511NY logo and a link to 511NY.org (logo assets come from NYSDOT); "511NY" may not be used in our product branding. Developer help: key required; throttling 10 calls / 60 s. Becomes verified once NYSDOT approves our access request. Camera images (Phase 8, read 2026-12-02): the agreement does not mention them and the 511NY FAQ says "Camera images come directly from the operating agency" — so 511NY cameras are LINK_ONLY in the camera registry until NYSDOT (and the operating agency) confirm re-display in writing.

### 511NJ incident and construction RSS feeds (`nj511-rss`)

- Provider: NJDOT / 511NJ (TRANSCOM region)
- Data: incidents; construction
- Terms: not yet located
- Verified: not verified
- Notes: Read 2026-11-30: the RSS feeds are public (511nj.org/client/rest/rss/RSSActiveIncidents, RSSActiveConstruction) and the channel says "Copyright 511nj.org". No terms of use for reuse could be found. Treated as NOT cleared for commercial display: pilot/prod refuse it (unverified) until NJDOT confirms reuse terms in writing. Camera imagery is governed by the camera registry (source `njdot`: LINK_ONLY until NJDOT authorizes re-display).

### Mapillary street-level imagery (destination previews, default adapter) (`mapillary`)

- Provider: Mapillary (Meta)
- Data: street-level images (thumbnails); image metadata (capture time, position, creator)
- Terms: https://www.mapillary.com/terms
- Verified: not verified
- Notes: Read 2026-12-06 — Terms (effective 2024-02-15): user content is licensed CC BY-SA unless Mapillary indicates otherwise (some datasets CC BY-NC-SA); apps must register for a client_id and "materially supplement" Mapillary (not merely redistribute); serving downloaded images from our own servers requires visibly displaying the Mapillary LOGO and linking to the Mapillary homepage or the image page; §12 commercial use is limited to (i) developing products / services / applications and (ii) services for clients — and requires safeguards against re-identifying or un-blurring people or plates, plus incident notice to Meta. API v4 docs (changelog to 2026-12-04): OAuth client token, radius search ≤ 50 m, limit ≤ 50; search 10,000/min, entity 60,000/min per app; no fee stated. We show the creator, "CC BY-SA" and a link with every image (enforced by test). Before marking verified: add the official Mapillary logo asset to the app (text attribution until then) and have counsel confirm our use fits §12.

### Google Street View Static images (destination previews, FALLBACK only) (`google-imagery`)

- Provider: Google Maps Platform
- Data: street-level images (Street View Static); panorama metadata
- Terms: https://cloud.google.com/maps-platform/terms
- Verified: not verified
- Notes: Read 2026-12-06 (developers.google.com Street View Static docs + policies, updated 2026-11-19; Maps Platform Terms; Service Specific Terms): pay-as-you-go per panorama, key (or OAuth) + billing on every request, 30,000 queries/min, images ≤ 640×640, signature recommended; metadata requests are free and unlimited; no caching except panorama IDs; show the "Google Maps" logo or text (sans-serif, 12–16sp, not wrapped/localised) with the image when it is not on a Google map; §3.2.3(e)(ii): Street View imagery and a NON-Google map may not be on the same screen — our maps are MapLibre/MapTiler, so Google images open only on their own map-free screen (flag for counsel); apps need a public Terms of Use and Privacy Policy. Fallback only: called when Mapillary answers with no suitable image; every call metered; bytes served `no-store`.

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

### Driver-contributed reports (wait times, gate taps, opt-in trip positions, entrance notes, photos) (`driver-contributions`)

- Provider: DrayVision users
- Data: wait-time reports; gate arrived / cleared taps; wait corrections; opt-in port trip positions (zone only); entrance notes; photos
- Terms: not yet located
- Verified: not verified
- Notes: Requires a contributor licence in our Terms before collection starts: until then pilot/prod refuse collection and display (451). Phase 10 built the safeguards: faces and plates are blurred before anything is public (uploads refused until a detector is chosen), all photo metadata is stripped, unblurred originals are deleted unless a documented moderation need keeps them to a deletion date, and nothing is public until a moderator or independent drivers verify it. Phase 11 (port waits): reports and gate taps are kept without the account (anonymous observation, time rounded to 5 min); GPS is per-trip opt-in with explicit consent, only positions within the zone around the gate are accepted, only the computed gate wait is kept anonymously, and raw sessions / positions / unpaired taps are deleted after ports.tracking.rawRetentionDays (default 30). No individual trace is ever returned, shown to other drivers, sold, or shared with advertisers (they get aggregate port-area placement only). GPS gate times count only once ports.waits.minGpsTrips (3) trips are in the window.

### Sponsored listings supplied by advertisers (business info, location, declared truck attributes) (`advertiser-listings`)

- Provider: Each advertiser
- Data: business name, address, phone, website link; location; advertiser-declared truck attributes
- Terms: not yet located
- Verified: not verified
- Notes: Phase 12. Display rights come from the advertising agreement, which does not exist yet: until counsel approves the agreement template (advertiser grants display of what they submit, confirms the claims are theirs, accepts the "Sponsored" label, context rules and aggregate-only reporting), pilot/prod serve no sponsored content. Declared truck attributes are shown as "Advertiser says" until DrayVision verifies them. Advertisers never receive driver-level or location data.

### NY/NJ terminal operators’ own status / gate pages (`terminal-status-pages`)

- Provider: Each terminal operator
- Data: gate status; gate hours; advisories
- Terms: not yet located
- Verified: not verified
- Notes: LINK_ONLY. No terminal’s terms of use have been checked, so the app only links to each terminal’s own page (status_link in data/ports/terminals.json) and never shows, caches or parses its content; ports.statusProvider stays "none". Gate hours and moves in the directory are entered by a person from the terminal’s published information, with source and last-verified date. Before any terminal feed is shown in the app: get that terminal’s written permission or verified terms, record them here, and mark the entry verified.

## Traffic cameras (Phase 8)

<!-- Source: data/cameras/registry.json (the production camera rights registry) -->

Camera registry version: `2026-12-02.1`

A camera is served only if it is registered here. The API refuses any other camera id, and it
never fetches an image for a camera that is not AUTHORIZED_EMBED.

- **AUTHORIZED_EMBED**: written authorization is on file. Our server fetches the still at the
  camera's refresh interval, never per device, and the app shows it with its timestamp in
  large type.
- **LINK_ONLY**: the app shows name, location and last-known conditions, with a link to the
  official camera page. It shows no image. This is a feature, not an error state.
- **DO_NOT_USE**: never served. The entry is kept so the decision is remembered.

### Camera sources

| Source | New cameras start as | Refresh floor | Image rate limit | Terms |
|---|---|---|---|---|
| `ny511` 511NY traffic cameras | **LINK_ONLY** | 30 s | none published | https://511ny.org/help |
| `njdot` NJDOT traffic cameras (511NJ) | **LINK_ONLY** | 30 s | none published | https://www.nj.gov/nj/legal.shtml |
| `port-approach` Port-approach public cameras (NY/NJ terminals) | **LINK_ONLY** | 30 s | none published | not yet located |

#### 511NY traffic cameras (`ny511`)

- Operator: NYSDOT and partner agencies (each image comes from the camera's operating agency)
- Attribution: powered by 511NY
- Official site: https://511ny.org
- Data rights entry: `ny511`
- Inventory: 511NY data feed "Camera inventory (XML)" (511NY For Developers page). Access is key-gated: Data Feed Request Form, reviewed weekly. The feed's documentation is sent on approval, so there is no importer until the key and documentation arrive; the format is not guessed. Until then, cameras are registered one at a time.
- Posture: LINK_ONLY until NYSDOT confirms in writing that camera images may be re-displayed in a commercial app. The 511NY Developer Access Agreement (updated 2026-09-18) covers the data feeds: redistribution and repackaging are allowed, the published or last-updated time must be shown, and attribution is "powered by 511NY". It says nothing about camera images, and the 511NY FAQ says "Camera images come directly from the operating agency." Ask the 511NY Program Manager (contact named in the agreement) and each operating agency before marking any 511NY camera AUTHORIZED_EMBED.

#### NJDOT traffic cameras (511NJ) (`njdot`)

- Operator: NJDOT and partner agencies (511NJ shows cameras on NJ Interstates, the NJ Turnpike and the Garden State Parkway)
- Attribution: Source: 511NJ / NJDOT
- Official site: https://511nj.org
- Data rights entry: none
- Inventory: No developer camera feed found. Cameras are registered one at a time from NJDOT's public camera pages, each checked individually.
- Posture: LINK_ONLY until NJDOT authorizes commercial re-display in writing. NJDOT's NJ511 page (nj.gov/transportation/commuter/511/web.shtm) says clicking a camera shows "the most recent camera image" and "Images on this page are refreshed approximately every 30 seconds." Section F of the NJ.gov Legal Statement lets anyone "view, copy or distribute State information found here" without obligation, unless a restriction is stated. It also warns that the State "makes no warranty that materials contained herein are free of Copyright or Trademark claims". It does not address the camera images shown on 511nj.org, some of which come from other agencies (NJ Turnpike Authority roads). No 511NJ terms of use for camera images were found. Recorded video is a separate NJDOT process (Traffic Camera Video Log Request Form).

#### Port-approach public cameras (NY/NJ terminals) (`port-approach`)

- Operator: Varies by camera (terminal operators, port authority); recorded on each camera
- Attribution: Image: camera operator (named on each camera)
- Official site: per camera
- Data rights entry: none
- Inventory: Manual: one camera at a time, each with its operator's terms recorded as evidence.
- Posture: Each camera is verified individually before it is registered: who operates it, whether its image is public, and whether the operator permits re-display in a commercial app. Written authorization makes it AUTHORIZED_EMBED; without one it is LINK_ONLY to the operator's page. None registered yet.

### Registered cameras

_No cameras are registered yet._ Until a camera is added here, with its evidence, the API serves none.
