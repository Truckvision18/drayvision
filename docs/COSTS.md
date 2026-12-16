# DrayVision costs

This file holds **verified** vendor figures with dates. It replaces cost estimates from the
original planning chat as each figure gets verified. If a number is not verified it says so;
config uses `null` for it (`services/api/config/*.ts`, `budgets.unitCostUsd`), and the API counts
those calls without pricing them.

_Last reviewed: 2026-12-10 (Phase 13: budgets per environment, degradation ladder, weekly cost report; no new vendor prices). Vendor rows carry their own verification dates (§3)._

## 1. Caveat on the planning-chat comparison (read first)

The planning chat compared two figures as if they were alternatives:

- a **metered commercial navigation SDK** at about **thousands of dollars per month** for
  1,000 drivers × 40 trips, and
- a **small tile-only figure** for a map-tile provider.

**These are different components, not equivalent full navigation packages.** A commercial
navigation SDK bundles routing, turn-by-turn guidance, traffic, map display and often
rerouting. A tile-only plan covers **map display only**. To match the SDK, the tile-only
approach still needs routing (self-hosted Valhalla: compute + storage + ops time), truck
restriction data and validation, traffic and incident feeds, tolls, imagery, hosting,
monitoring and on-call. Don't quote the gap between the two figures as "savings" anywhere.

## 2. Pilot budget: a planning allowance, not a quote

Budget the pilot as **one combined allowance** for mapping + hosting + data + monitoring:

| Item | Figure | Status |
|---|---|---|
| Combined pilot allowance (mapping + hosting + data + monitoring) | **$500–$2,500 / month** | Preliminary planning range from the source chat. **Not verified.** |

- `config/pilot.ts` sets `budgets.monthlyUsd.total = 2500` (the top of the range) as a
  **guard rail**, not a quote. What happens as spend rises is in §4a.
- Each environment has its **own** budget and its own keys (Phase 13): dev $50 / month (a sandbox
  ceiling), pilot $2,500, prod **none yet**. `config/prod.ts` leaves `budgets.monthlyUsd.total`
  null on purpose, and prod refuses to start until it is set from the pilot's actuals. Prod never
  inherits the pilot figure.
- `budgets.fixedMonthlyUsd` (hosting, database, monitoring) is **null**: no hosting price is
  verified (§3). Until it is set, the budget fraction counts metered provider spend only, so the
  guard rail fires later than the real total would.
- **Before scaling past the pilot, replace this range with metered actuals** from the weekly cost
  reports (`GET /ops/reports`, §4a) and the shared meter (`meter_daily`, `GET /meter`, `GET
  /ops/budget`), plus the hosting and monitoring invoices.

## 3. Vendor figures (to be verified)

Fill each row from the vendor's current pricing page or signed contract. Record the date and
a link. Then set the matching `budgets.unitCostUsd.<provider>` in config.

| Provider | Component | Unit | Unit cost (USD) | Free tier | Source / contract | Verified on | Verified by |
|---|---|---|---|---|---|---|---|
| MapTiler (Flex) | Vector tiles / styles (via `/tiles` proxy) | per 1k API requests (request-billed: see §3a) | **$0.15 / 1k** extra requests; plan **$30 / month** | **500k requests + 25k sessions / month** on Flex (Free plan: non-commercial only) | maptiler.com/cloud/pricing | 2026-11-06 | read from the public page — confirm on the account's own plan page |
| Tollsmart | Toll estimates (Phase 6) | per API call (tiered plans: 1 HTTPS request = 1 call; Google pay-as-you-go: origin + destination = 3 usage units; OSM = 1 unit) | **not public**: tier prices and the extra-query rate are only shown in the Developer Console | **30-day free trial per API** (Google and OSM each); trial allowance only in the console | developer.tollsmart.com (About, Q&A, Terms) | 2026-11-30 | read from the public pages; prices need a console account (registration token from Tollsmart) |
| Mapillary (API v4) | Street-level previews, default adapter (Phase 9) | per API call (search + entity lookups) | **no fee stated** in the API docs or Terms | n/a; rate limits: **search 10,000 / min, entity 60,000 / min per app**, tiles 50,000 / day | mapillary.com/developer/api-documentation (changelog to 2026-12-04); mapillary.com/terms (effective 2024-02-15) | 2026-12-06 | read from the public pages; content CC BY-SA, logo + link required when serving from our servers (RIGHTS.md) |
| Google Maps Platform: Street View Static | Street-level previews, FALLBACK only (Phase 9) | per 1k image requests (SKU 9BD0-A2EE-44C3, Essentials) | **$7.00 / 1k** (10,001–100,000 / month), $5.60 (–500k), $4.20 (–1M), $2.10 (–5M), $0.53 (5M+) | **10,000 free events / month** | developers.google.com/maps/billing-and-pricing/pricing (updated 2026-11-19) + Street View Static usage & billing | 2026-12-06 | read from Google's public pages; pay-as-you-go, billing account + key on every request, 30,000 queries/min. Off in pilot until Google confirms pass-through serving |
| Google Maps Platform: Street View metadata | Coverage check before any paid image (Phase 9) | per request (SKU 3168-48A9-5C8C) | **$0**: free cap "Unlimited" ("without consuming quota") | unlimited | same pricing list + metadata docs | 2026-12-06 | read from Google's public pages |
| MapTiler: Satellite Hybrid (`hybrid-v4`) | Aerial view in the preview (Phase 9) | per raster tile request (weight **4** per 512 px tile, §3a) | billed as MapTiler requests ($0.15 / 1k extra on Flex) | inside the plan's request allowance | maptiler.com/maps (map id), maptiler.com/cloud/pricing | 2026-12-06 | map id read from MapTiler's maps page; whether satellite is included on Flex is **not stated**: confirm with MapTiler |
| 511NY | Traffic events (Phase 7); camera inventory feed (Phase 8) | per API call (key required) | **no fee** ("There is no fee for access to the 511NY data feeds") | n/a; throttled to **10 calls per 60 s** | 511NY Developer Access Agreement (updated 2026-09-18) + developer help | 2026-11-30 | read from 511ny.org's official pages; access is by request form, reviewed weekly. Camera **images** are not fetched: 511NY cameras are LINK_ONLY (RIGHTS.md) |
| NJDOT / 511NJ cameras | Traffic camera images (Phase 8) | per image request | none charged (public pages, no key) | n/a; NJ511 page: images "refreshed approximately every 30 seconds" | nj.gov/transportation/commuter/511/web.shtm; NJ.gov Legal Statement | 2026-12-02 | read from NJDOT's official pages. Not fetched: LINK_ONLY until NJDOT authorizes commercial re-display |
| Port-approach cameras | Traffic camera images (Phase 8) | per operator | _per operator; none registered_ | — | each operator's own terms | — | registered one camera at a time with its terms as evidence |
| 511NJ | Incident + construction RSS (Phase 7) | per request | none charged (public RSS, no key) | n/a; channel `<ttl>` 1 minute | 511nj.org/client/rest/rss/… | 2026-11-30 | observed; reuse terms not found (rights entry unverified) |
| Valhalla (self-hosted) | Routing compute | per month (instance size) | _unverified_ | n/a | — | — | — |
| FHWA NBI / NYC DOT Low Bridges | Restriction data (Phase 5) | per download | none charged (public download, no key) | n/a | fhwa.dot.gov/bridge/nbi, data.cityofnewyork.us rn6h-i66u | 2026-11-30 | observed while downloading; licence terms tracked in RIGHTS.md |
| Postgres (managed) | DB | per month | _unverified_ | — | — | — | — |
| Redis (managed) | Cache | per month | _unverified_ | — | — | — | — |
| Monitoring / logging | APM + logs | per month | _unverified_ | — | — | — | — |

## 3a. MapTiler: what we're billed for, and how we count it

The planning chat said to start on a low-cost commercial "Flex" tier and re-verify before
relying on it. Re-verified **2026-11-06** from MapTiler's public pages (fetched and read; links below):

| Fact | Value | Source |
|---|---|---|
| Current plan name / price | **Flex — $30 / month (USD)**, commercial use allowed; extra traffic billed monthly; a spending limit can be set | [pricing](https://www.maptiler.com/cloud/pricing/), [controlling expenses](https://docs.maptiler.com/guides/account/controlling-expenses/) |
| Included on Flex | 25k map sessions / month, **500k API requests / month** (also 3k search sessions, 10k 3D sessions) | pricing |
| Overage on Flex | $2.50 / 1k map sessions, **$0.15 / 1k API requests** | pricing |
| Free plan | 5k sessions, 100k requests; "testing, PoC, prototyping, personal, or non-commercial use"; MapTiler logo required — **not usable for the pilot** | pricing |
| Session definition | Starts when a user opens a page with the map; ends on reload, after 6 h, or at 10,000 requests | [sessions vs requests](https://docs.maptiler.com/guides/maps-apis/maps-platform/tile-requests-and-map-sessions-compared) |
| **Which billing unit applies to us** | Sessions exist only for MapTiler SDK JS / Leaflet plugin. "If you built your map app using MapTiler API combined with 3rd party clients and libraries, then the traffic is tracked by request. Switching to sessions is not technically possible." MapLibre React Native (and our proxy) → **request-billed** | sessions vs requests |
| Request weights | Vector tile 1; 512 px raster 4; 256 px raster 1; static map image 15; **TileJSON, style JSON, fonts: free**. Sprites aren't listed — we count them as 1 (conservative) | sessions vs requests |

**So the cost driver is vector-tile requests that reach MapTiler.** The proxy counts every
upstream request per kind and weights it with `tiles.maptiler.requestWeights`; `/usage/maps`
reports `billable_requests` per day and per device, and an estimated cost at the overage rate
(an upper bound — it ignores the 500k included requests). The monthly Meter applies
`budgets.monthlyUsd.tiles` with the same unit price and stops calling MapTiler at the hard stop.

Terms that shape the design (MapTiler [General](https://www.maptiler.com/terms/) + [Cloud](https://www.maptiler.com/terms/cloud/) terms, read 2026-11-06):

- **Proxy (§6):** "individual end-users must generate direct requests directly to MapTiler
  infrastructure … Upon request, with MapTiler's approval and additional fees incurred, the
  Service may be used via a Customers' proxy server." → Default mode is proxy *pending
  approval*; pilot/prod refuse to boot in proxy mode until `MAPTILER_PROXY_APPROVAL_REF` is set.
  **Action: request proxy approval from MapTiler and record any proxy fee here.** The fee may
  change the comparison with `TILE_DELIVERY=direct` (allowed today, but then MapTiler's dashboard is
  the only per-request count) or `TILE_SOURCE=self-hosted`.
- **Server-side caching (§7) is prohibited** → MapTiler responses are never cached by our API.
  **Device caching (§5) is allowed** ("temporary personal cache … for use by a single end-user")
  → we send `Cache-Control: private` and size the on-device ambient cache from config.
- **Bulk downloading (§6) needs a written agreement** → route-corridor prefetch is off for
  MapTiler until `tiles.maptiler.bulkDownloadAgreementRef` is set (it's on for self-hosted tiles).
- **No redistribution as screenshot / static image (§7)** → shared views are text + attribution
  for MapTiler; a map image is only attached for self-hosted (OSM) tiles.

### Test day: reconcile with the MapTiler dashboard

1. Run the pilot build for one full **UTC** day with `TILE_SOURCE=maptiler`, `TILE_DELIVERY=proxy`,
   using a MapTiler key that **only the proxy uses** (other apps on the key break the comparison).
2. Drivers / testers can watch their own counts in the app (Trucks → *Map usage (debug)*).
3. Next day: read that day's request total from MapTiler's Analytics page, then
   `npx tsx scripts/reconcile-map-usage.ts --day YYYY-MM-DD --dashboard <requests>`.
   It compares with our `billable_requests` and fails outside `tiles.reconcileTolerance` (±2 %).
4. Record the result in the change log below. If MapTiler's day isn't UTC, align the window
   first (to verify on the day). If sprites turn out to be free, set their weight to 0.

The ±2 % tolerance covers day-boundary skew and in-flight requests. It is a starting value, to
be revised from the first test day.

## 3b. Tollsmart: verified terms and what they mean for cost (read 2026-11-30)

The planning chat described "a one-month developer trial with a request allowance". Here is
what the public pages say today:

- **Trial:** "Each plan comes with a 30-day free trial." Google and OSM are separate APIs,
  each with its own trial. The trial allowance is shown only in the Developer Console. An
  older version of the Toll API page, as indexed by search, said "up to 10,000 API calls".
  The current page doesn't give a number, so treat 10,000 as unverified.
- **Commercial pricing is not public.** "Choose an API plan in the Developer Console and
  review its current price and included usage." A console account needs a registration
  token, which you request from Tollsmart.
  **`budgets.unitCostUsd.tolls` stays `null` until a figure is read from the console.**
- **Billing:**
  - Plans auto-renew and are invoiced each interval, with payment due within two weeks.
    After 30 days unpaid, queries stop.
  - At the allowance, the default is to **stop access until the next period**. The
    alternatives are to auto-upgrade a tier, or to pay the extra-query rate.
- **Caching: not allowed.** The Developer Terms say:
  - "You may not cache, store, or export any toll content";
  - no redistribution from a cache;
  - a device may cache for up to 30 days, for one end user only.

  So with Tollsmart, **every planning request that asks for tolls costs one Tollsmart call per
  route candidate offered** (up to 4). We can't reuse an estimate across drivers, or on our
  server for the same driver. Only the driver's own device keeps it (re-opening a planned
  trip makes no new call).

  This conflicts with Phase 6's "cache by geometry/profile/departure, no new provider call"
  requirement. The rights rule wins: `TollService` only caches when the rights registry
  allows it, and for Tollsmart it doesn't. Options:
  - negotiate caching rights;
  - price only the selected route;
  - use a second provider whose terms allow caching. The registry makes that a config change.

## 4. How costs are controlled in code

- **Mobile never calls a metered provider.** Every metered call goes through the API's
  `meteredCall()` path: rights check → cache → budget check → provider → meter. A scaffold
  test fails if `apps/mobile/src` references a provider host or key.
- **Cache TTLs** for each provider are set in config (`cache.ttlSeconds`). The rights registry
  can lower them (`maxCacheTtlSeconds`) when the terms require it.
- **Per-device rate limits** are set in config (`rateLimits.perDevice`).
- **Budgets** are set per environment (`budgets.monthlyUsd`), with alert and hard-stop
  fractions.
- **Traffic feeds** (Phase 7): polled ONCE for the whole fleet by the single traffic worker,
  never per driver, never from devices, and never beyond each feed's published rate limit
  (`traffic.feeds[].rateLimit`). Every upstream call is metered (`feeds511`). The 511 feeds
  cost nothing today, and traffic is never degraded to save cost (Phase 13 rule).
- **Toll estimates** (§3b): calculated at route planning only, never on reroutes or reopening;
  cached by (route geometry hash, truck pricing fingerprint, departure bucket) only where the
  provider's terms allow it; priced only for routes the safety layer didn't reject; every call
  metered per day with an alert threshold (`budgets.dailyCallAlert.tolls`) on `/meter`; a
  failing provider is not called again during `tolls.failureBackoffSeconds`.
- **Traffic cameras** (Phase 8): images are fetched server-side, only for `AUTHORIZED_EMBED`
  cameras.
  - Each camera is fetched at most once per refresh interval across ALL API instances (a lease
    in the shared cache) and within each source's rate limit.
  - Devices read our cache and never call a source. A load test proves 1 device and 300
    devices cause the same number of upstream fetches.
  - Every fetch is metered (`cameras`). At the budget hard stop, the last good image is served
    (within `cameras.maxImageAgeSeconds`) and the source isn't called.
  - `LINK_ONLY` cameras cost nothing: no fetch, just a link to the official page.
  - No camera source charges a fee today. Our own cost is egress: each still a device views is
    served from our cache. Phase 13 measures it.
- **Destination preview imagery** (Phase 9):
  - Mapillary first: free, metered as `mapillary`. Search results and images are cached for 1 day,
    so a creator's deletion or a privacy re-blur reaches drivers within a day.
  - Google Street View Static only when Mapillary answers with no suitable image, never when
    Mapillary fails. A free metadata call (`imagery_metadata`) comes first, so a paid image is
    only requested where a panorama exists.
  - The image itself (`imagery`, $7.00 / 1k list price, the free 10,000 ignored, so an upper
    bound) is fetched only when the driver opens it on its own screen. It is never cached
    (Google's terms), so every view is metered. Daily alert: `budgets.dailyCallAlert.imagery`.
  - The aerial view is ordinary MapTiler tile traffic (raster weight 4) on the tile meter.
- **Port intelligence** (Phase 11): no vendor is called. Wait estimates come from our own
  database: anonymous driver observations, built when a terminal is requested. No terminal
  status feed is integrated (`ports.statusProvider: none`), so there is no price or term to
  verify yet. Each terminal's own page is a link out. Our own costs are database rows and
  egress:
  - Opt-in trip positions arrive at most one per 10 s, batched (≤ 500 per request, ≤ 5,000 per
    session), only from inside the 2 km zone.
  - They are deleted after `ports.tracking.rawRetentionDays` (30).
  - Report and session endpoints have per-driver daily limits (`ports.limits`).
- **Sponsored locations, stops directory and metrics** (Phase 12): no vendor is called and no
  price or term was needed. Organic places are a local file (`data/services`, from an OSM export);
  sponsored listings, events and metrics are rows in our own Postgres. Our costs are rows and
  egress:
  - `sponsored_events`: at most one row per phone per listing per dedupe window
    (`sponsored.dedupe`: impressions 24 h, detail views and inquiries 1 h), at most
    `pins.maxPerView` (10) pins and `directory.maxSponsored` (2) ads per answer.
  - `driver_activity_days`: one row per active phone per day, deleted after
    `metrics.activityRetentionDays` (400) by the worker (`IntervalJob 'metrics'`).
  - Directory searches use the facilities rate-limit group; the advertiser dashboard is capped at
    366 days per request.
  - Billing advertisers is out of scope (a later project); there is no payment provider yet.
- **Map tiles**: request-weighted metering per device per day (`/usage/maps`), no
  server-side cache for MapTiler, private device cache, corridor-only prefetch (when allowed),
  budget hard stop, and a config flag (`TILE_SOURCE` / `TILE_DELIVERY`) to move to self-hosted
  tiles without an app release.

## 4a. Phase 13: budgets, alerts, degradation and reports

The meter is **shared**: every API and worker process buffers its metered calls and syncs them to
the `meter_daily` table every `ops.meter.syncIntervalSeconds` (10 s), per provider, per UTC day
and per month. Budgets act on the fleet-wide total, and a restart picks the month back up.

Spend is compared with the environment's monthly budget (`budgets.monthlyUsd.total` plus
`fixedMonthlyUsd` once known):

| Share of the monthly budget | What happens | Alert |
|---|---|---|
| 50 % | nothing changes | `BUDGET_THRESHOLD` (WARNING), once a month |
| 80 % | nothing changes | `BUDGET_THRESHOLD` (WARNING), once a month |
| 100 % | **1. Street View fallback off**: previews use Mapillary only; a Google image returns `FEATURE_PAUSED` | `BUDGET_THRESHOLD` (HIGH) + `BUDGET_DEGRADATION` |
| 105 % | **2. Tile prefetch off**: `/tiles/config` stops offering corridor packs (devices pick it up on their next config fetch) | `BUDGET_DEGRADATION` |
| 110 % | **3. Camera proxy refresh slowed** ×`cameraRefreshSlowdownFactor` (4), capped so no image is older than `cameras.maxImageAgeSeconds` | `BUDGET_DEGRADATION` |
| 125 % | Circuit breaker (`hardStopAtFraction`, from Phases 3 / 6): **priced** metered calls stop and serve from cache only (tiles beyond the device cache, tolls, Google images, camera fetches). Free providers are never stopped | `BUDGET_HARD_STOP` |

- The ladder runs in exactly that order (`budgets.degradation`, validated at boot: the steps can't
  be reordered, skipped or put above the hard stop). The 100 / 105 / 110 % spacing is our choice:
  the spec gives the order, not the thresholds.
- **Routing, safety validation and traffic alerts never degrade for cost.** They are not on the
  ladder, the hard stop never applies to `traffic` / `feeds511`, and a test proves route planning,
  `/safety/validate` and `/traffic` answer byte-for-byte the same at 0 % and at 1,000 % of budget.
- Daily call alerts (`budgets.dailyCallAlert`): tolls 500 / day, Google images 200 / day.

Reports, generated by the worker (stored in `ops_reports`, alert `REPORT_READY`):

- **Daily ops summary** (yesterday, UTC): active drivers, route sessions, safety rejections with
  the top hazards, provider spend against the budget, feed health.
- **Weekly one-page cost report** (Monday–Sunday): spend by provider, cost per active driver, cost
  per route session, and its caveats (unpriced providers, hosting not included, a week that spans
  two months). These are the numbers the Phase 14 sustainability assessment is made from.

## 5. Change log

| Date | Change | By |
|---|---|---|
| 2026-11-04 | Scaffold: caveat and planning range recorded; no vendor figures verified. | scaffold |
| 2026-11-06 | MapTiler plan, session definition, request weights, overage and terms verified from public pages; pilot tile budget now priced at $0.15/1k billable requests. | build |
| 2026-12-02 | 511NY Developer Access Agreement read (no fee; 10 calls / 60 s throttle; published time must be shown). 511NJ RSS observed (no fee; terms not found). | build |
| 2026-11-30 | Tollsmart trial, billing and caching terms read from developer.tollsmart.com; prices not public (console only). Toll caching follows the rights registry (Tollsmart: none). Daily toll-call alert threshold added. | build |
| 2026-11-30 | Phase 5 restriction sources (FHWA NBI, NYC DOT Low Bridges) downloaded without charge or key. Tolls are no longer priced for routes the safety layer rejects. | build |
| 2026-12-06 | Phase 9 imagery: Google Maps Platform pricing list (Static Street View $7.00 / 1k after 10,000 free; metadata free), Street View Static usage, billing and policies read; Mapillary API v4 docs and Terms read (no fee stated; rate limits); MapTiler Satellite Hybrid map id read. `budgets.unitCostUsd.imagery` = $0.007 (upper bound). | build |
| 2026-12-06 | Phase 11 port intelligence: no new vendor. No terminal status feed integrated (none has verified display rights; terminals' own pages are links). Costs are our own storage and egress, bounded by per-driver limits and 30-day raw retention. | build |
| 2026-12-07 | Phase 12 sponsored locations, directory and metrics: no new vendor, no payment provider (billing out of scope). Organic places from an OSM export (rights entry unverified; ODbL question open). Costs are our own rows, bounded by dedupe windows, per-answer caps and 400-day activity retention. | build |
| 2026-12-10 | Phase 13 operations: no new vendor price. Separate budgets per environment (prod has none until set from pilot actuals); alerts at 50 / 80 / 100 %; degradation ladder Street View fallback → tile prefetch → camera refresh at 100 / 105 / 110 %; hard stop stays at 125 % for priced providers only; weekly cost report. Verified for the readiness check: Valhalla's `/status` returns `version` and `tileset_last_modified` (UNIX time) (valhalla/valhalla `docs/docs/api/status.md`, read via GitHub code search). **Not verified:** the Alpine package name `postgresql16-client` used in the API image (the package index wasn't reachable from the build environment); the image build runs `pg_dump --version` so a wrong name fails the build. | build |
| 2026-12-02 | Phase 8 cameras: NJDOT's NJ511 page and NJ.gov Legal Statement read (no fee, ~30 s refresh, no commercial re-display grant). No camera source is fetched yet (all LINK_ONLY), so there's no upstream cost. Proxy fetches are capped at one per camera per refresh interval fleet-wide, and metered. | build |
| 2026-12-16 | Docker check of the API image. No new vendor and no price. The Alpine package name is now verified by building the image. Alpine 3.24's package index has `postgresql16-client` (16.16-r0). Alpine 3.25, which plain `node:22-alpine` moved to in Dec 2026, has only `postgresql17/18/19-client`. The image now pins `node:22-alpine3.24` (Node 22.24.0). A 17 client can dump the 16 server, but its restore into 16 fails (`unrecognized configuration parameter "transaction_timeout"`), so the client stays at the server's major. The dev stack was run in Docker: build, `up`, smoke, a backup and restore drill inside the image (32 of 32 tables), and `up-routing` on the synthetic network. | build |
