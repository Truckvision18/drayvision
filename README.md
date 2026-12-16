# DrayVision

Truck-safe navigation for drayage drivers. This is a TypeScript monorepo with strict TS everywhere and tests from day one.

```
apps/mobile/          React Native (iOS + Android) + MapLibre — the driver app
services/api/         Node/TS API (Fastify) — the ONLY place metered keys live
services/routing/     Self-hosted Valhalla config + reproducible OSM tile build
packages/shared/      Shared domain types (TruckProfile, Route, Hazard, Facility, Camera, TollEstimate)
data/                 Verified restriction datasets, golden-route corpus, facility seeds
infra/                docker-compose: dev (api + db + cache [+ routing]), pilot + prod stacks; env examples
docs/                 RIGHTS.md (generated), COSTS.md (verified figures only), SAFETY.md, GO_LIVE.md + gate/ (Phase 14)
```

## Ground rules

1. **Mobile never calls a metered provider.** It calls our API. The API does the rights check,
   cache lookup, budget check, provider call and metering, all in one path
   (`services/api/src/cache/metered.ts`). A repo test enforces this.
2. **No magic numbers in code.** Cache TTLs, rate limits, hazard thresholds, cost budgets and
   refresh intervals live in config, and each environment can override them:
   - API: `services/api/config/{default,dev,pilot,prod,test}.ts`, selected by `DRAYVISION_ENV`.
     The config is validated with zod at boot.
   - Mobile: `apps/mobile/src/config/`.
3. **Every route is safety-validated** against our verified restriction data
   (`services/api/src/safety`), independently of the routing engine. The order of authority is
   Safety Validation > Routing Engine > Map Display. A `REJECT`ed route is never offered, not
   even with a warning. Restriction data is incomplete, and **absence of a restriction record is
   not evidence that a road is safe**. See `docs/SAFETY.md`.
4. **Rights before display.** Each data source has an entry in the rights registry. Pilot and
   prod refuse sources that are still unverified. `docs/RIGHTS.md` is generated from the
   registry.
5. **Costs come from verified figures** (`docs/COSTS.md`), not chat estimates.

## Setup

Prerequisites: Node **≥ 20.11** for the API and shared packages (the mobile toolchain for
React Native 0.88 needs **≥ 22.11**; `.nvmrc` pins 22), Docker with Compose v2, and Xcode or
Android Studio for the app.

```bash
make setup
```

`make setup` does four things:

1. installs dependencies (npm workspaces for shared + api; `apps/mobile` is installed standalone),
2. copies `infra/.env.example` to `.env` if it's missing,
3. starts db (Postgres + PostGIS), cache (Redis), the api and the worker in Docker (compose starts
   the api and worker once db and cache are healthy),
4. runs the **smoke test**. It **fails loudly** if a key that `DRAYVISION_ENV` requires is
   missing or blank, then checks `/health`.

On a fresh clone the smoke test (and the api container) **will fail until you set
`MAPTILER_KEY`** in `.env`. That is intended. To see what each environment requires, look at
`requiredEnv` in `services/api/config/*.ts`. To run locally with no keys at all, set
`TILE_SOURCE=mock` in `.env`. That gives a placeholder map credited "Mock aerial (development
only)" instead of MapTiler; it is for local work, not for pilot or prod.

Until a routing graph is built and served, the API is up but **not ready**: it refuses routes,
`docker compose ps` shows the api as unhealthy (its healthcheck is "ready"), and the smoke test
passes with a note. Build the graph (`make extract`, `make tiles`; see
`services/routing/README.md`), then run `make up-routing`. It starts Valhalla on those tiles,
restarts the API so it loads the new graph, and waits until the API is ready.

### Unit tests: no keys, no Docker

```bash
make test        # vitest (shared + api + repo scaffold) and jest (mobile)
make typecheck   # strict tsc across shared, api, tests, scripts, mobile
```

Tests run with `DRAYVISION_ENV=test`, which mocks every provider and requires no environment
variables. Mobile tests stub MapLibre and make any unmocked `fetch` fail.

### Running the app

```bash
cd apps/mobile
npm start
npm run android                                  # or:
(cd ios && bundle install && bundle exec pod install) && npm run ios
```

The app opens to an empty map on the **Plan** screen. The map style comes from
`<api>/tiles/style.json`.

## Runbook

| Task | Command |
|---|---|
| Start / stop the stack | `make up` / `make down` |
| Logs / status | `make logs` / `make ps` |
| Health + data versions | `curl localhost:8080/health` (503 until the startup sequence passes) |
| Ready? (container healthcheck / load balancer) | `curl localhost:8080/ready` |
| Metering snapshot (calls, cache hits, spend) | `curl -H "x-ops-token: …" localhost:8080/meter` (no token needed in dev) |
| Pilot stack (Phase 13) | `cp infra/env/pilot.env.example .env.pilot`, fill in, then `make pilot-up` / `make pilot-ps` / `make pilot-logs` / `make pilot-down` |
| Production stack | `make prod-up` (its own `.env.prod`; refuses to serve until prod has its own budget) |
| Budget, alerts, reports, backups | `GET /ops/budget`, `/ops/alerts`, `/ops/reports`, `/ops/backups`, `/ops/retention` (ops token) |
| Backup + restore drill on a throwaway database | `make ops-drill PG_IT_URL=postgres://…` |
| Smoke test against a running stack | `make smoke` (`SMOKE_API_URL=…` to point elsewhere) |
| Apply DB migrations to `$DATABASE_URL` | `make migrate` (the local container applies them on first boot) |
| Regenerate `docs/RIGHTS.md` after a registry change | `make rights-doc` (a test fails if you forget) |
| Build routing tiles (Phase 4) | `make tiles EXTRACT=services/routing/extracts/<region>-<YYYY-MM-DD>.osm.pbf SHA=<sha256>` |
| Serve built tiles and restart the API on them | `make up-routing` (waits until the API is ready) |
| Real-engine routing tests (synthetic network) | `make routing-deps` once (in a venv), then `make routing-it` |
| Run the API outside Docker | `npm run dev:api` (uses `.env` values in your shell) |

### `/health`

`/health` returns `status` (`ok`, `degraded` or `not_ready`), `ready`, `version`, `git_sha`,
`environment` and `data_versions.{routing_graph, routing_engine, restrictions, facilities,
rights_registry, camera_registry}`. It also returns `dependencies.{db, cache, routing}`, the
startup sequence step by step (`readiness`), each traffic feed's last successful poll
(`feeds`), each camera source's last good fetch (`camera_sources`) and today's upstream error
rate per metered provider (`provider_errors`). Phase 14 adds `rollout`: the stage, whether
coverage is required, whether the rollout data is valid, the coverage / pull-back / camera-audit
versions, counts of corridors, regions and audited cameras, active pull-backs, and whether
advertiser inventory is open.

- `routing_graph` is the OSM extract date recorded by `build-tiles.sh`, or `not-built`;
  `routing_engine` is the Valhalla version it was built for.
- It answers **503** while the API is not ready (Phase 13). In dev without a built graph the
  sequence stops at `ROUTING`: routes are refused, the rest of the API works (`make smoke`
  accepts this in dev only).

### API routes

Public: `/health`, `/ready`, `/traffic?bbox=`, `/facilities[?bbox=]`, `/facilities/:id`,
`/tiles/style.json`, `/tiles/proxy/*`.

Per account (see [Truck profiles](#truck-profiles)): `/profiles…`, `POST /route`,
`POST /tolls`, `GET /tolls/:id`, `POST /safety/validate`, `POST /hazard-reports` (parked only),
`GET /hazard-reports/mine`.

Traffic (Phase 7): `GET /traffic?bbox=`, `POST /traffic/corridor`. Phase 14: the corridor
response also carries `guidance` for the route ahead, so a pull-back reaches a trip already under
way.

Cameras (Phase 8): `GET /cameras?bbox=`, `POST /cameras/corridor`, `GET /cameras/:id/still`.

Destination preview (Phase 9): `GET /destinations/resolve?q=`, `GET /facilities/:id/preview`,
`GET /imagery/street/:provider/:id[?heading=]`.

Driver contributions (Phase 10, parked only): `GET /contributor/me`,
`GET /contributions/photo-policy`, `GET /contributions/no-photo-zones`, `POST /contributions/photos`,
`POST /contributions/notes`, `POST /facilities/:id/conditions`, `GET /contributions/mine`,
`GET /facilities/:id/contributions/open`, `POST /contributions/:id/validations`,
`POST /facilities/:id/entrances/:entranceId/validations`, `GET /contributions/:id/photo`.
Facility operators (no account): `POST /facilities/:id/operator-flags`.

NY/NJ port (Phase 11): `GET /ports`, `GET /ports/terminals/:id`, `GET /ports/terminals/:id/wait`
(no account); `POST /ports/terminals/:id/gate-events|wait-reports|wait-corrections` (account,
parked only); opt-in trip sharing `POST /port-tracking/sessions`, `GET /port-tracking/sessions/current`,
`POST /port-tracking/sessions/:id/points`, `POST /port-tracking/sessions/:id/stop` (account).
`GET /facilities/:id/preview?move=<moveId>` is Know Before You Go for one move at a terminal.

Sponsored locations & stops directory (Phase 12): `GET /sponsored?context=&bbox=` (planning-map
pins), `GET /services/search?kind=&near=lng,lat[&q=][&context=]`, `GET /sponsored/listings/:id?context=`,
`POST /sponsored/listings/:id/inquiries` (parked only). Advertisers: `GET /advertiser` (dashboard
page) and `GET /advertiser/dashboard[?from=&to=]` (their own totals only).

Ops (need `x-ops-token` outside dev/test): `GET /meter`, `GET /traffic/feeds`, `GET /cameras/registry`, `GET /usage/maps`, `POST /safety/replay`,
`GET /safety/validations?route_id=`, `GET|POST /review/hazard-reports…`, `/moderation/…` (Phase 10 queue,
decisions, operator flags, log, maintenance), `GET /ports/directory`, `POST /ports/maintenance` (Phase 11),
`/advertising/advertisers…`, `/advertising/listings…` (incl. `POST …/attributes/:key/verification`),
`GET /advertising/events?from=&to=`, `GET /metrics/summary?month=`, `POST /metrics/maintenance` (Phase 12),
`GET /ops/readiness`, `POST /ops/readiness/check`, `GET /ops/budget`, `GET /ops/alerts`,
`GET /ops/reports[/:kind/:start]`, `POST /ops/reports/generate`, `GET /ops/retention`,
`GET /ops/backups` (Phase 13; served even while not ready).

Every request and response body is defined once in `packages/shared` as a zod schema, and the
TypeScript types are derived from it. Every error is `{ error: CODE, message }` (`ApiErrorSchema`).
`services/api/test/contract.test.ts` calls every endpoint and validates each payload against
its shared schema.

Street-level imagery (Phase 9) is wired: Mapillary is the default adapter and Google Street View
Static the fallback (off in pilot until Google confirms pass-through serving; see Phase 9 below).
MapTiler (tiles), Valhalla (routing) and the 511 traffic feeds are wired. Cameras have no
provider shell: a camera exists only if it is in the camera rights registry (Phase 8).

`POST /route` takes a `RouteRequest`: `origin`, either `destination_facility_id` or
`destination_coords`, `truck_profile_id` and `departure_time`. A facility destination is
routed to its **verified truck entrance** (Phase 9). With no verified entrance it goes to the
facility's address point and says so (`destination_target.message`: "Truck entrance not yet
verified — navigating to address"). With neither, it is refused (`FACILITY_NO_TRUCK_ENTRANCE`). The response is
`{ outcome, routes, rejected, primary_rejected, blocking_hazards, message }`:
- `routes` holds only routes that passed safety validation (`PASS` / `PASS_WITH_WARNINGS`).
  When the engine's primary is rejected, the first safe alternate is promoted.
- `outcome: NO_VERIFIED_SAFE_ROUTE` means every candidate was rejected: `routes` is empty, and
  `blocking_hazards` lists why, with sources.
- Each route records `data_versions`: graph, restrictions, rights registry, and the exact
  `truck_profile_id` and `truck_profile_version` it was computed for.
- Each route carries `guidance` (Phase 14), decided for this request: `TURN_BY_TURN`, or
  `PLANNING_ONLY` with `reason`, `message` and `ref`. See [Phase 14](#phase-14-validation-pilot--go-live-gate).

Errors: **422** `PROFILE_INCOMPLETE` (with `missing_fields`), `NO_ROUTE` or
`FACILITY_NO_TRUCK_ENTRANCE`, and **502** when the routing engine is unreachable.

## Map and tiles

**One map, everywhere.** `apps/mobile/src/map/MapView.tsx` (MapLibre React Native) is the only
map in the app: plan, navigate and facility views all use it. A repo test fails if another map
SDK is added, or if anything outside `src/map/` imports the SDK.

**Layers, bottom to top:**
- base roads
- route
- truck restrictions / hazards
- traffic incidents
- cameras (parked only)
- facilities and truck entrances
- sponsored pins (purple; planning map only, parked only, and only in a driver context; the pin
  label and its detail page say "Sponsored")

Every layer is always mounted in that order, and toggles only change visibility. The API also
appends `dv-anchor-*` layers to the style, and each overlay is pinned below the next anchor.
Drivers switch layers from the **Layers** button. Camera images only show while parked, and
camera data isn't even fetched while moving.

**Attribution** ("© MapTiler", "© OpenStreetMap contributors", each linking to its copyright
page) is drawn by the app on top of every map at all times. It is included in every shared
route. With MapTiler, a share is text only: its terms forbid redistributing map images. A UI
test fails if any map instance lacks attribution.

**Tile source is a server config flag, not an app setting.** The app reads `GET /tiles/config`
at launch and on every foreground. The response carries the style URL, attribution, billing
unit, device-cache size, and prefetch and export policy.

| Env var | Values | Effect |
|---|---|---|
| `TILE_SOURCE` | `maptiler` (default) · `self-hosted` · `mock` | which tiles every app uses — flip and restart the API, no app release |
| `TILE_DELIVERY` | `proxy` (default) · `direct` | MapTiler through our API (needs MapTiler's written approval in pilot/prod: `MAPTILER_PROXY_APPROVAL_REF`), or straight from MapTiler with a restricted `MAPTILER_CLIENT_KEY` |
| `SELF_HOSTED_TILES_URL` | URL | our own tile server (the exit ramp if hosted-tile costs grow) |

Tile URLs are namespaced per source (`/tiles/<source>/…`), so device caches never mix sources,
and an old source's URLs answer `410 TILE_SOURCE_CHANGED`.

**Cost controls.** MapTiler bills this integration **per request**: map sessions exist only
for MapTiler's JS SDK. A vector tile counts 1, while style, TileJSON and fonts are free. Details
and verified figures are in `docs/COSTS.md` §3a.
- **Counting:** the proxy counts every upstream request by kind, per device per day.
  `GET /usage/maps/me` feeds the in-app debug panel (Trucks → *Map usage (debug)*), and
  `GET /usage/maps` gives all devices (ops token outside dev).
- **Sessions:** the app reports each map session (plan / navigate / facility) for
  per-user-per-day analytics.
- **Reconciliation:** `scripts/reconcile-map-usage.ts` checks a test day against the MapTiler
  dashboard (±2 %).
- **Caching:**
  - Our API never caches MapTiler content (its terms forbid it); our own tiles may be cached.
  - Devices keep a private, on-device ambient cache for the working area (size from config).
  - Prefetch covers only the active route corridor plus the destination area, and is off for
    MapTiler unless a bulk-download agreement is configured.

## Truck profiles

Everything downstream (routing, tolls, safety, ports) keys off the truck profile.

- **Several per account:** different tractors or loads, up to `profiles.maxPerAccount`.
- **Stored server-side:** Postgres `truck_profiles`, plus an immutable `truck_profile_versions`
  history. The app caches profiles on the device.
- **Fields:** height, weight, length, width, axle count, and a hazmat flag with classes. Also the
  toll transponders held (network only, never the tag number), an optional home terminal,
  `is_default`, and created/updated timestamps. All measurements are SI; the app shows
  feet/inches and pounds.
- **Exactly one default** per account. The first profile becomes the default, and deleting the
  default promotes another.

**No route, toll or safety call runs without a complete profile.** A profile can be *saved*
with blanks (`null`), but every profile-dependent endpoint answers
`422 PROFILE_INCOMPLETE` — "Complete your truck profile: add height and weight…" — until
height, weight, length, width, axles and the hazmat answer are all present. There is no
fallback rig, inline dimensions are refused, and the mobile app no longer has a default
profile. Plausibility bounds (`PROFILE_BOUNDS` in `packages/shared`) catch unit mistakes, such
as inches typed into a metres field.

**Versioning:**
- Every real edit bumps `version`. A no-op save doesn't, and neither does changing the default flag.
- `PATCH` must send `expected_version`. A stale edit from another device gets
  `409 VERSION_CONFLICT`; it never silently overwrites.
- Routes and toll estimates record the profile version, and every cache key includes it, on the
  server (Redis) and on the device. So an edit can't serve a route computed for the old truck.
  The app purges those cached routes on the spot and replans any route it's showing.
- `GET /profiles/:id/versions/:v` returns the exact snapshot a route used, even after the profile is deleted.

| Endpoint | |
|---|---|
| `GET /profiles` | the account's profiles, default first |
| `POST /profiles` | create (may be incomplete) → 201 |
| `GET /profiles/:id` | current version |
| `PATCH /profiles/:id` | edit; body needs `expected_version` |
| `POST /profiles/:id/default` | make default |
| `DELETE /profiles/:id` | soft delete → 204 (history kept) |
| `GET /profiles/:id/versions/:version` | historical snapshot |

**Accounts:** real sign-in isn't built yet.
- In `dev` and `test`, the account comes from an `x-account-id` header (`auth.mode: dev-header`).
- In `pilot` and `prod`, `auth.mode: token` fails closed: account endpoints return `501` until
  sign-in exists. They never trust that header.

**Database:** existing local databases need migration 002 (`make migrate`). New ones get it
automatically. `make test-pg` runs the profile-store behaviour suite against Postgres,
including concurrent edits from two devices.

## Phase 14: validation, pilot & go-live gate

DrayVision does not launch turn-by-turn because the code is finished. It launches when every item
on the go-live checklist is true. **`npm run gate`** is the check. It decides from what the
repository can check itself plus evidence that a person writes in `docs/gate/` after doing the
work. **`docs/GO_LIVE.md`** has the procedure, evidence formats, stages and pull-back rule.

```bash
npm run gate
```

```bash
npm run gate -- --json
```

The first prints PASS / FAIL / NEEDS EVIDENCE for each item and exits 0 only when every item
passes. The second prints the report as JSON; the report from a passing run is the evidence for
the PILOT approval.

Today the gate says **NOT READY: 1 of 12 pass (2 fail, 9 need evidence)**. Nothing is filled in to
make it pass.

- **Turn-by-turn only where it's verified.** Every route carries `guidance`, decided per request:
  - `TURN_BY_TURN`; or
  - `PLANNING_ONLY` with a reason and the message the driver sees.

  The decision comes from the stage and from `data/rollout/coverage.json` (covered corridors in
  the closed beta, launched regions from the pilot on). The app plans, previews and explains a
  planning-only route but never guides it: Go reads "Plan only" and Know Before You Go's Start is
  disabled. A route with no decision is planning-only. A missing decision never means go.
- **Safety pull-backs** (`data/rollout/pullbacks.json`) win over coverage. Scopes: all, a coverage
  entry, a corridor, an area, or hazmat.
  - They take effect within 30 s, with no restart.
  - They reach trips already under way at the next navigation poll, with a spoken notice.
  - A pull-back is lifted only with the explanation, the fix and the re-passed gate items.
- **Fail closed.** Invalid rollout data at boot stops the API from starting. Invalid data while
  running makes every route planning-only and raises a `ROLLOUT_DATA_INVALID` alert.
- **Cameras.** Only audited `AUTHORIZED_EMBED` cameras are embedded (`data/rollout/camera-audit.json`,
  matching the camera's current rights evidence). Every other camera is link-only, or not shown if
  it has no official page.
- **Advertiser inventory** is refused below the FEATURE_EXPANSION stage.
- **Stages** live in `rollout.stage`. Pilot and prod start in the CLOSED_BETA stage. Every later
  stage needs its approval recorded, and pilot / prod refuse to start without it. `/health` reports
  the rollout state.

### Phase 14 decisions and open items

- **The gate can't pass from this repository alone.** The remaining items are real-world work: the
  live-router corpus run, a commercial provider comparison, an independent route review, the toll
  spot-check, the camera audit, 30 verified facilities, the verified terminal directory, real-device
  drives, 30 days of cost actuals, and the published privacy policy. No evidence was made up.
  `data/facilities` and the terminal directory are still empty (Phases 9 and 11), so items 6 and
  7 fail.
- **Closed beta = planning-only everywhere** until corridors are listed in `coverage.json`. Each
  corridor needs its golden cases and its route review.
- **Port intelligence is on from the closed beta.** The stage list says "port intelligence on" at
  the pilot launch, but checklist item 7 needs the port pilot live in the limited beta. Port
  intelligence never decides a route, so turning it on earlier carries no safety risk.
- **Cameras are audited-only in every stage, closed beta included.** The spec names audited feeds
  at the pilot launch. The header's rights rule wins, so the stricter rule applies everywhere.
- **No invite list in the API.** Closed-beta access is controlled by app distribution (TestFlight /
  Play closed testing). Turn-by-turn is limited by coverage either way.
- **"Driver-contributed directory promoted"** (stage 3) is not built. There is no promotion surface
  yet. Contributions are accepted and moderated in every stage.
- **Hazmat is the only feature-level pull-back scope.** A miss in any other feature is pulled back
  by where it happened (corridor, area, region) or as a whole (`ALL`).
- **A trip under way learns of a pull-back at its next navigation poll** (≤ 60 s). A phone that's
  offline learns of it only when it reconnects. Its route was safety-validated when it was planned.
- **The device check has a step for every parked-only surface** (cameras, previews, uploads,
  sponsored, directory, profile edit). The spec names four, and a test keeps the steps in step with
  the app.
- **The iOS location purpose string now lists every use:** routes, guidance, the driving lock,
  shared reports and photos, and opt-in gate-wait sharing.
- **`/health`'s `rollout` block is optional in the schema**, so the app still parses an older
  server's answer.
- **Fixed:** `npm run smoke` pointed at a file that never existed (`scripts/smoke.mjs`). It now
  runs `tsx scripts/smoke.ts`.

### Phase 14 acceptance

```bash
npx vitest run services/api/test/rollout.test.ts services/api/test/gate.test.ts
```

```bash
cd apps/mobile && npx jest --ci __tests__/rollout.test.tsx
```

```bash
npm run gate
```

The last one exits 1 (NOT READY) until the evidence exists.

## Addendum v1.3: the iPhone layout

The phone app (`apps/mobile`) follows the v1.3 iPhone design, built at 393 × 852 pt and laid
out from the device's own size and safe-area insets, so it fits every iPhone from 375 to 430 pt
wide without sideways scrolling. Desktop v1.2 is unchanged. All of the geometry is in one pure
module (`src/phone/layout.ts`), driven by `config.phone`.

From top to bottom, everything floats over a full-screen map:

- **Status row**, under the Dynamic Island / notch: a small **LIVE / NOT LIVE** pill and the
  **Parked / Driving** toggle.
- **Search pill** (field, Go, voice), with text at 17 pt so iOS doesn't zoom on focus.
- **Navy turn banner**: the selected route's first turn. It shows only when there is a route.
- **Map attribution**, on a fixed line the sheet never covers.
- **Round map buttons** on the right edge: Bridges (with a red count of low bridges on the
  selected route), Cams (parked only), Parking and Scales. Each toggles its layer. They form one
  column on the bigger screens and a 2 × 2 cluster on the 375-wide ones, and show only at peek.
- **Locate (◎)**, on the left, riding on top of the sheet.
- **The sheet**, with exactly three heights:
  - **peek** (178 pt): the fit strip, one arrival line and ▶ GO.
  - **half** (about 47 % of the screen): adds the stats row and the route options.
  - **full**: everything, scrolling inside.

  Drag the handle, or tap it to cycle the three heights. Switching tabs opens a peeking sheet to
  half. Re-tapping the tab you're on collapses it, so it can always be closed one-handed from the
  bottom. GO stays at the sheet's bottom edge at every height.
- **Floating pill tab bar**: Map, Before You Go, Reports, Ports, Stops. The active tab is a blue
  pill.

Where the words come from:

- **Fit strip**: the selected route's safety result and your own truck profile, e.g. "✅ Fits
  your truck — Lowest bridge 14′0″ · you: 13′6″ · weight & bans checked", or an amber "⚠️ TIGHT"
  when the safety layer called a clearance tight. Clearances round down and your truck rounds up.
  It is also the My Truck chip: tap it for your truck profiles. Your truck's height, weight and
  axles are on screen at all times.
- **Arrival line**: "10:58 AM · 26 min — Port Newark · 11.4 mi · Tolls $8.50 est.".
- **Route options**: in plain words ("Best for your truck", "No tolls", "Shorter, but tight
  bridge"), each with its reason. Picking one updates the strip, the arrival line and the stats
  together.

During a trip the Map tab becomes turn-by-turn guidance. While the truck isn't confirmed parked,
or you chose Driving, the app is navigation only: no tabs and no sheet.

**Acceptance** (this environment has no Mac, so no simulator):

```bash
cd apps/mobile && npx jest --ci __tests__/phone.test.tsx   # layout on SE / 13 mini / 15 / 15 Pro Max sizes, snaps, locate, tabs, locks, VoiceOver
npx vitest run test/iphone.test.ts                          # launch settings, no text under 12 pt, no sideways scrolling
```

### v1.3 decisions and open items

- **Not yet run on simulators or phones.** The layout checks use the commonly published
  safe-area insets for each model, not measured ones. The native launch changes (`Info.plist`,
  `LaunchScreen.storyboard`, `SceneDelegate.swift`) haven't been compiled. Both are on the
  Phase 14 checklist.
- **Web clip**: there is no web build of the driver app, so there is nowhere for the web-clip tags
  (apple-mobile-web-app-capable, black-translucent, theme color #07182e) to go. The native app
  does the equivalent instead: full-screen portrait, a light status bar from the first frame,
  and a navy launch screen and window.
- **The SAMPLE pill is LIVE / NOT LIVE.** The app never shows sample data, so the pill reports
  the live feeds from our API's `/health` instead. Any feed that is stale, never polled or
  switched off, or an API that can't be reached, shows NOT LIVE (rule 10).
- **Parked / Driving can only add restrictions** (the safety rule wins over v1.1's "Parked
  unlocks everything"). Driving locks cameras, reports, previews and browsing at once. Parked
  hands the decision back to the phone's motion check, so it never unlocks a moving truck. While
  that check hasn't confirmed the truck is stopped, the toggle shows an amber dot. The choice
  isn't saved between launches.
- **The handle rises above the bottom half at half and full.** The full height that rule 4 asks
  for puts it there. At peek it is in the bottom half, and the tab bar collapses the sheet from
  any height.
- **Voice search isn't built.** It needs a speech-to-text decision: Apple's on-device recognizer
  or a vendor. That is a privacy choice about the driver's voice. The button says it's not
  available yet.
- **Parking and Scales** filter the facility layer to truck parking and scales. `data/facilities`
  ships empty, so they show nothing until facilities are added with evidence.
- **The v1.1 nine-button report grid with today's counts isn't built.** The API takes three
  hazard report kinds (plus the Phase 11 port reports) and has no counts endpoint. The three
  kinds are now 84 pt cards.
- **"Frosted glass" is a translucent navy fill with a hairline edge.** No blur module is
  installed, and adding one is a new native dependency.
- **The sheet uses a critically damped spring**, close to the iOS sheet motion but not Apple's
  exact curve. With Reduce Motion on, snaps are instant.
- **The Bridges badge** counts every low-clearance structure our data has on the selected route,
  including ones your truck clears.

## Phase 13: operations — costs, monitoring, deployment

The app is free to drivers, so uncontrolled metered usage is treated as a bug. Everything below
runs in pilot and prod; dev runs the same code with a $50 sandbox budget.

### Deployment

`infra/docker-compose.pilot.yml` (and `infra/docker-compose.prod.yml`, identical apart from its
name, env file and environment; a test keeps them in step) runs:

| Service | What | Restart | Volumes |
|---|---|---|---|
| `db` | Postgres 16 + PostGIS | unless-stopped | `db-data` |
| `cache` | Redis | unless-stopped | — |
| `routing` | Valhalla 3.9.1 (pinned digest) serving the dated tile set; never rebuilds on start | unless-stopped | `services/routing/valhalla_tiles` |
| `migrate` | one-shot: applies `services/api/migrations`, exits 0 | no | — |
| `api` | the API; published on `127.0.0.1:8080` by default (TLS proxy in front) | unless-stopped | `data/` read-only (restriction / facility / camera / port datasets), `services/routing` read-only (`data-version.json`), `contributions` |
| `worker` | feed polling, image + port maintenance, retention, ops sweep, reports, backups | unless-stopped | as api, plus `backups` |

**Startup sequence, every start, no exceptions:** load config → verify keys → DB reachable and
migrated (meter month loaded) → routing engine healthy with the extract version recorded in
`data-version.json` (Valhalla `/status`: `version` and `tileset_last_modified` must match what
the graph was built for and what the engine served at startup) → rights registry → safety
self-check (the validator must reject a synthetic unsafe route) → serve. Any failure: `/health`
and `/ready` answer 503, nothing but health / ready / ops is served, and an alert goes out. The
checks re-run every 15 s (every 2 s until the first pass). A later failure (the routing container
is killed, the graph is rebuilt under it, the safety layer breaks) stops route planning and
validation at once — even a cached route — until it recovers. In pilot a dependency that is still
starting (Valhalla loading tiles) gets 180 s before the alert; config, keys, rights and safety
alert at once.

**Environments are fully separate:** `.env.pilot` / `.env.prod` (templates in `infra/env/`) carry
their own provider keys and say whose they are (`DRAYVISION_KEYS_ENV`; a mismatch refuses to
start). Budgets are per environment, and prod has none until it is set from the pilot's actuals,
so it refuses to start.

### Cost metering and budgets

Every metered call (tiles, tolls, Street View images, camera fetches, feed polls) is counted per
provider, per UTC day and per month in the shared `meter_daily` table (synced every 10 s by every
process). Alerts at 50 / 80 / 100 % of the monthly budget; at 100 % non-essential features degrade
in this order: Street View fallback off → tile prefetch off (105 %) → camera proxy refresh slowed
(110 %). Routing, safety validation and traffic alerts never degrade for cost. Details and the
table: `docs/COSTS.md` §4a. The worker writes a daily ops summary and a weekly one-page cost report
(spend by provider, cost per active driver, cost per route session): `GET /ops/reports`.

### Health, logging and alerts

- Logs are JSON lines keyed by `request_id` (echoed as `x-request-id`; a sane client value is
  kept) and, for route decisions, `route_id`. A scrubbing stream removes API keys, tokens, auth
  headers, secrets from `.env` and driver coordinates (pairs, `lat`/`lng`/`bbox`/`near` params,
  location fields) before anything is written. `ops-logging.test.ts` proves it.
- Alerts go to the log, the `ops_alerts` table and `ALERT_WEBHOOK_URL` (generic JSON), deduplicated
  per key (one per outage; budget thresholds once a month). **CRITICAL is reserved for the safety
  layer** (`SAFETY_VALIDATION_ERROR`, `SAFETY_VALIDATION_OUTAGE`). Others: `NOT_READY`,
  `FEED_STALE`, `CAMERA_SOURCE_STALE`, `BUDGET_*`, `DAILY_CALLS`, `MODERATION_BACKLOG`,
  `PORT_PIPELINE_FAILURE`, `RETENTION_FAILURE`, `BACKUP_FAILURE`, `REPORT_*`.

### Backups and retention

- The worker takes a daily `pg_dump` (custom format) with a manifest (sha256, schema version, row
  count per table from the same snapshot), keeps 30 days, and restore-drills each one into a
  scratch database (checksum, schema, every table's rows), then drops it. Raw Phase 11 trip data
  (`port_trace_points`, `port_tracking_sessions`, `port_gate_events`) is dumped as structure only:
  a backup must not outlive the 30-day raw retention.
- Restriction datasets are versioned files (`data/restrictions/versions`), and every route records
  the version it was validated against, so any historical decision can be replayed (Phase 5).
- Retention jobs (Phase 10 contribution originals past their deletion date and entrance decay,
  Phase 11 raw trip positions and gate events past 30 days, Phase 12 activity days) write a
  deletion report to `retention_log` (`GET /ops/retention`); a failure alerts.

### Phase 13 acceptance

```bash
npx vitest run services/api/test/ops-*.test.ts services/api/test/deploy.test.ts
PG_IT_URL=postgres://… npx vitest run services/api/test/ops-pg.test.ts   # real pg_dump / pg_restore drill
```

The dev stack was run in Docker on 2026-12-16:
- the image build;
- `make up` and `make smoke`;
- a backup and restore drill inside the image (`pg_dump` 16.16, all 32 tables restored);
- `make tiles` and `make up-routing` on the synthetic test network, after which `/route`
  returned routes.

The pilot stack still needs its own host: run `make pilot-up` there and check
`curl -s 127.0.0.1:8080/health`.

## Phase 12: sponsored locations & advertisers

Advertisers fund the free app, inside the ground rules: every sponsored item is **labelled**,
**contextual**, shown on **planning / parked surfaces only**, and **never an input** to a route, a
safety result or a wait estimate.

**The app.** Tabs are **Map · Navigate · Before You Go · Ports · Stops · Reports**. Truck profiles
open from the **My Truck** chip in the header.

- **Contextual inventory** (`sponsored.contextCategories`, server config). A sponsored listing is
  served only in a driver context its category is mapped to:

  | Driver context | Advertiser categories |
  |---|---|
  | Planning a fuel stop (`FUEL_STOP`) | Truck stops, fuel cards |
  | Approaching / planning a port move (`PORT_MOVE`) | Container yards, chassis providers |
  | Viewing a warehouse / facility (`FACILITY_VIEW`) | Truck parking, repair services |
  | Reporting a breakdown, parked (`BREAKDOWN`) | Mobile mechanics, tire companies |
  | Searching for facilities / services (`SERVICE_SEARCH`) | Warehouses, truck service providers |

  The rule is enforced in the store query and checked again in the service; out-of-context
  placement is a bug and throws. Every driver route requires the context. The app never picks
  categories: it sends the context it is in (the facility being planned on the map, the search
  kind in Stops, Breakdown help).
- **Surfaces.**
  - *Sponsored map pins*: purple, unlike any safety or facility marker; planning map only, and
    only while a facility is being planned (port terminal → port move, fuel → fuel stop, other
    → facility visit). The pin label and the detail page say "Sponsored". The navigation and
    facility maps never show them.
  - *Stops & services directory* (Stops tab, parked only): fuel, parking, repair, tires and yards
    near the truck. Organic places come from `data/services` (see its README, ships empty) with
    attribution. At most `maxSponsored` (2) sponsored results, each labelled, and never ranked
    above a safety-relevant place (legal truck parking, rest areas) or an organic result at least
    `clearlyMoreRelevantRatio` (1.5×) as relevant. The app shows the server's order unchanged.
  - *Advertiser detail page*: business info, location, truck details (parking spaces, overnight,
    service bays…). Each detail says who says so: "Advertiser says" until ops verify it
    (`POST /advertising/listings/:id/attributes/:key/verification` → "Verified by DrayVision
    <date>"). Call and Directions are counted; Directions plans an ordinary, safety-validated
    truck route; Website is a plain link.
  - *Breakdown help* (Reports tab, parked): opens Stops on repair and tire services in the
    `BREAKDOWN` context.
- **Never an input.** `sponsored/` imports nothing from routing, safety, ports, tolls or traffic,
  and none of those import `sponsored/` or `metrics/` (scaffold test). The influence acceptance
  test plans routes, validates safety and reads wait estimates with sponsored content enabled,
  disabled and absent, and gets byte-identical responses.
- **Metrics pipeline** (`services/api/src/metrics`, `008_sponsored.sql`), measured from the
  moment the migration ran (`measured_since`):
  - Monthly active drivers and repeat-usage rate: one row per pseudonymous phone per active day.
    The pseudonym is an HMAC with `METRICS_PSEUDONYM_KEY` and the month, so it can't be linked
    across months. Rows are deleted after `metrics.activityRetentionDays` (400).
  - Route sessions (`POST /route`, not reroutes).
  - Sponsored impressions, detail views and inquiries: listing, advertiser, kind, context and the
    hour only. No account, device, position or session is stored with them; a phone counts once
    per listing per window (`sponsored.dedupe`) through a short-lived cache marker. Events from
    `nonBillableDeviceIds` are kept but not billable.
- **Advertiser dashboard** (`GET /advertiser`): the advertiser's own impressions, detail views
  and inquiries, as totals by day and by listing. Never driver-level data. The summary,
  definitions and notes say only what was measured. Billing is out of scope: billable events are
  recorded accurately for a later invoicing project.
- **Honesty rule.** `GET /metrics/summary` reports only measured numbers, with
  `measured_since` and whether the month is complete. Until the Phase 14 gate records an
  assessment from real numbers (`metrics.freeModelAssessment`), it says the free model is **not
  assessed** and is not described as self-sustaining.
- **Fail-closed until decided**: pilot / prod serve no sponsored content until counsel approves
  the advertising agreement (`advertiser-listings` rights entry unverified), and the advertiser
  dashboard answers `501` there until advertiser sign-in exists.

## Phase 11: NY/NJ port intelligence (the pilot)

The pilot market starts where the plan says: the NY/NJ terminals. In the app this is the **Ports**
tab, which replaces the Facilities tab (the facility map is its **Map** segment).

- **Terminal directory** (`data/ports/terminals.json`, see its README). Each terminal is a
  facility (Phase 2/9 model). The directory adds the port area, operator, gate hours and gate
  notes as published, the moves the terminal handles, and a link to its own status page. Every
  record names its source and last-verified date. A record older than `ports.staleAfterDays`
  (30) is labelled **stale** in the list, on the terminal and in Know Before You Go. Phase 8
  cameras within `ports.cameraRadiusM` (3 km) are listed with their distance. They are parked
  only, and a LINK_ONLY camera stays a link. **The directory ships empty**: each terminal needs
  verified published information before it goes in.
- **Move flow.** Terminal → move (import pickup, empty return, …) → Know Before You Go,
  pre-filled for that move. It shows the move's published process and appointment rule, the gate
  wait, gate hours, how fresh the terminal's information is, and the optional wait sharing.
  Navigation targets the **move's own verified gate**. When that gate isn't verified it targets
  the terminal's verified truck entrance and says so. The route is the Phase 4 + 5 safety-checked
  route, with tolls from Phase 6.
- **Wait estimates** (`services/api/src/ports/estimate.ts`). The sources, in order of trust:
  1. Anonymous gate times from drivers who opted in to share a trip (`GEOFENCE_DWELL`). These
     count only once at least `minGpsTrips` (3) trips are in the window.
  2. Driver reports: "arrived at gate" / "cleared the gate" pairs (`DRIVER_GATE_TIMES`) and
     "I waited N min" (`DRIVER_REPORT`).
  3. A terminal-published status, where one has verified display rights. **None does yet**
     (`ports.statusProvider: none`).

  Each source has a weight. The estimate is the weighted median and range over the last 2 h. It
  is **HIGH** confidence only with enough weighted samples (8) and fresh ones (newest ≤ 30 min),
  **MEDIUM** with fewer, and otherwise **LOW**. Older reports (up to 6 h) give a LOW "old
  reports" estimate, and with nothing at all it says "No data — we won't guess". The headline is
  always "About N min wait (low–high) · X confidence", and the **basis** line comes with it
  ("From 12 DrayVision trips in the last 2 h…", "Only 2 driver reports… — low confidence").
  Corrections from drivers on site ("gate is moving fast / stopped") shape the estimate and are
  **shown as part of it**.
- **Reports from the gate** (account, **parked only** through the shared gate `uploads`):
  arrived / cleared, a wait report, and a correction. Each is stored **without the account**: as
  an anonymous observation with its time rounded to 5 min, one per driver per terminal per 2 h,
  under daily limits.
- **Opt-in trip sharing** (`port/PortTrackingContext.tsx`). It is off unless the driver turns it
  on for this trip, after a disclosure built from the server's own terms: the zone, the session
  limit and the retention. The driver turns it on while parked and can stop it with one tap
  anywhere, including the driving screen. It also stops on arrival, when the trip ends, and
  after `maxSessionHours` (8).
  - The phone keeps and sends **only positions inside the zone**: 1.2 mi (2 km) around the
    move's gate, at most one every 10 s. The server discards anything outside the zone or the
    session's time.
  - On stop or expiry, the server works out the time from joining the queue (800 m) to passing
    the gate (75 m) and keeps only that number, anonymously.
  - Raw sessions, points and unpaired "arrived" taps are **deleted** after
    `tracking.rawRetentionDays` (default 30, allowed 1–30) by the worker (`IntervalJob 'ports'`)
    or `POST /ports/maintenance`.
- **Privacy guarantees** (tests prove them):
  - No route returns a trace, a point or another driver's session. The sweep in `ports.test.ts`
    calls every GET route the API registers, with every id it knows, as the driver and as ops,
    and checks that no response contains a shared point. The only points route is the driver's
    own upload.
  - A driver who never opted in contributes no observations.
  - Advertisers (Phase 12) get aggregate port-area placement only: no sponsored code can read
    tracking or wait data (scaffold rule).
- **Storage**: `007_ports.sql`: `wait_corrections`, `port_tracking_sessions` (one active per
  account), `port_trace_points` and `port_gate_events`, plus a source check on
  `wait_time_observations`. `make test-pg` runs the store suite against Postgres.
- **Fail-closed until decided**:
  - In pilot / prod every driver-data route answers `451` until the contributor licence is in
    our Terms, because the `driver-contributions` rights entry is unverified. The app then hides
    reports and the opt-in and says sharing is switched off.
  - Stop always works.

## Phase 10: driver contributions & moderation

Drivers add what they know about a facility, from a parked truck only. Nothing they send is
public, or changes navigation, until it is verified.

- **What drivers can send** (Know Before You Go → "Add what you know", behind the shared
  parked-only gate `uploads`):
  - **Photos** with fixed labels: truck entrance (with a map pin and its street), security gate,
    receiving office, staging area, loading docks, parking available, no overnight parking,
    entrance moved / closed, other (needs a note). The system camera only, a fresh capture, never
    the photo library, never saved to the camera roll. The app shows the public-roads reminder
    first.
  - **Notes**: hours observed, check-in procedure, staging / wait, free text.
  - **Conditions**: entrance blocked, construction, unusual wait (with a rough duration). They are
    live at once, labelled "not yet validated", **confirmed** once two drivers report the same
    thing, and expire on their own (`contributions.conditionTtlSeconds`, 72 h).
  - **Confirmations**: "entrance correct", "entrance wrong", "photo outdated", on the verified
    entrance and on other drivers' open pins.
- **No-photo zones** (`data/no-photo-zones/`): the app asks `GET /contributions/photo-policy`
  **before the camera opens**, and a refusal never opens it. The server checks again at upload,
  against the device location, the pin, the facility and the photo's EXIF location. Each zone
  names its source. **The list ships empty**: it needs sourced entries (see its README).
- **The photo pipeline** (`services/api/src/contributions/pipeline.ts`): JPEG / PNG only, with a
  size and pixel cap. Orientation is applied, then the photo is resized. Faces and licence plates
  are found by a detector, then pixelated and blurred with padding. The output is re-encoded with
  **no EXIF / XMP / IPTC / ICC metadata**, and the pipeline refuses to return a copy that still
  has any. The EXIF capture time (offset-corrected) and location are read for checks (far from
  the pin, capture in the future, old capture), and the raw location is never stored. The
  unblurred original is **deleted** after processing unless `contributions.originals.retain` is
  set with a documented `reason`; a retained original gets a deletion date, and the worker
  purges it then.
- **Entrance states**: UNVERIFIED → DRIVER_VERIFIED (2 independent confirmations from ESTABLISHED
  drivers, or a moderator) → NEEDS_REVIEW (a driver reports it moved / closed / wrong: it stops
  being a navigation target at once, and navigation falls back to another verified entrance or
  the address point) → upheld, or retired. A DRIVER_VERIFIED entrance nobody has confirmed for
  `decayAfterDays` (365) goes back to UNVERIFIED, and its pin re-opens for confirmations.
  Know Before You Go shows each photo's capture date and last-confirmed date, and an entrance
  dispute banner.
- **Trust**: a NEW account's contributions go to moderators only, and its confirmations don't
  count. A moderator approving one of its contributions makes it ESTABLISHED. Drivers can't
  confirm their own work or confirm twice in a round. Daily limits per account
  (`contributions.perAccountPerDay`). SUSPENDED accounts can't contribute.
- **Moderation** (ops, `x-ops-token` outside dev/test): `GET /moderation/queue` (entrance disputes
  first, then disputed contributions, operator flags, new contributions; each with its SLA state,
  `moderationSlaHours`), decisions (approve / reject / edit labels / uphold / retire), entrance
  decisions, contributor state, operator flags, and `GET /moderation/log`: **append-only**,
  enforced by a database trigger. A rejection reason is shown to the contributor in "My
  contributions" (Reports tab).
- **Facility operators** can flag a contribution (`POST /facilities/:id/operator-flags`, no
  account, rate-limited per facility). A flag is not a takedown: a moderator upholds or dismisses
  it, and the decision is logged.
- **Privacy**: other drivers never see who contributed. Confirmation replies are the public view
  only, and moderator identities stay internal. Photos are served only by
  `GET /contributions/:id/photo`, which checks status and viewer for every request.
- **Storage**: Postgres (`006_contributions.sql`) and photos in the `contributions` volume
  (`var/contributions` in dev). The worker runs maintenance (decay and the original purge) once per
  `maintenanceIntervalSeconds` across replicas.
- **Fail-closed until decided** (see the flags below): photo uploads answer `503` until a face /
  plate detector is chosen (`contributions.redaction.detector: none`). In pilot / prod,
  everything answers `451` until the contributor licence is in our Terms (the
  `driver-contributions` rights entry is unverified).

## Phase 9: Destination Preview & Know Before You Go

The driver sees the right entrance, and what it looks like, before starting the trip.

- **The flow** (Know Before You Go tab): type a delivery address → it resolves to a facility in
  our directory (`GET /destinations/resolve`, abbreviations like St/Street match; no external
  geocoder, so an address outside the directory is never guessed) → **Preview Destination**
  (`GET /facilities/:id/preview`) → the route is planned → **Start Navigation**.
- **Navigation target** (`navigationTarget()` in `packages/shared/src/facility.ts`, used by both
  `/route` and the preview):
  - the **verified** truck entrance's coordinates (`OFFICIAL` / `DRIVER_VERIFIED`, with who and
    when), never the street-address point;
  - no verified entrance → the address point (`facilities.geom`, now documented as the address
    point) and the plain words "Truck entrance not yet verified — navigating to address", with
    an offer to mark the entrance after arrival (the Phase 10 contribution flow);
  - neither → no route (`FACILITY_NO_TRUCK_ENTRANCE`).
- **Imagery** (`services/api/src/providers/imagery/`): `ImageryProvider.getStreetLevel(coords,
  radius)` returns images with URL, attribution, capture date and licence.
  - **Mapillary first** (API v4 radius search, ≤ 50 m). Every image shows "© Mapillary · photo
    by <creator> · CC BY-SA", linked to mapillary.com, and its capture date. Enforced by tests
    (server and app).
  - **Google Street View Static is the fallback only**: it is called when Mapillary *answers*
    with no suitable image (none, undated or outside the radius), never when Mapillary fails.
    The free metadata call comes first, and every call (metadata and image) is metered. Images
    are never cached (`no-store`, even on the device) and carry "Google Maps".
  - Google's terms forbid Street View imagery and a non-Google map on the same screen, and our
    maps are MapLibre/MapTiler. So a Google image only opens on its **own full screen** with no
    map. Interactive Street View is out of scope for v1.
  - Old (> `imagery.oldAfterDays`) or distant (> `imagery.nearM`) images are labelled and always
    show their capture date. Nothing is presented as current.
  - Devices never call an imagery vendor: images come from `GET /imagery/street/:provider/:id`.
    Keys stay on the server, and Mapillary's token is never sent to its CDN.
- **Aerial view**: MapTiler's "Satellite Hybrid" style (`tiles.maptiler.aerialStyleId:
  hybrid-v4`), delivered like the base map, with attribution.
- **Know Before You Go** is one pre-trip screen with five sections:
  1. the entrance + preview (street level, aerial, verified driver photos, facility notes);
  2. the route's Phase 5 safety result;
  3. the Phase 6 toll estimate with its computed-at time;
  4. reported facility conditions, each with age and validation state, or "No data — we won't
     guess";
  5. Phase 8 cameras on the approach.

  Then a single **Start Navigation**. All imagery sits behind the shared parked-only gate
  (`previews`). While a trip is moving the screen isn't reachable at all.
- **Config**: `providers.imagery` (`mock` | `mapillary`), `providers.imageryFallback` (`none` |
  `mock` | `google`), `imagery.*` (radius, labels, Google size / fov, `proxyApprovalRef`),
  `preview.*`. Keys: `MAPILLARY_ACCESS_TOKEN` (pilot) and `GOOGLE_MAPS_API_KEY` (only with the
  fallback on). Pilot/prod refuse `imageryFallback: google` until
  `imagery.google.proxyApprovalRef` / `GOOGLE_STREETVIEW_PROXY_APPROVAL_REF` is set.
- Verified driver photos, entrance disputes and driver condition reports come from Phase 10
  (below). Wait-time observations show with their age.

## Phase 8: traffic cameras (authorized feeds only, parked-only viewing)

- **Rights registry first, cameras second** (`services/api/src/rights/cameras.ts`):
  - Every camera is a record in `data/cameras/registry.json`: `camera_id`, source, location,
    `rights_status` (`AUTHORIZED_EMBED` | `LINK_ONLY` | `DO_NOT_USE`), `rights_evidence` (who
    authorized it, terms URL or agreement), `recorded_at`, `refresh_interval_s`.
  - The registry is validated at boot. For example, `AUTHORIZED_EMBED` needs written
    authorization and an https image URL, `LINK_ONLY` needs the official page and no image
    URL, and mock sources are refused outside dev/test. A bad registry stops the API.
  - `decideCamera()` is the only way to a camera. An unregistered camera is `404
    CAMERA_NOT_REGISTERED`, `DO_NOT_USE` (or a source switched off in
    `cameras.disabledSources`) is `451`, and a `LINK_ONLY` still is `451 CAMERA_LINK_ONLY`.
    Image adapters only accept the branded type that `decideCamera()` returns for authorized
    cameras, so the compiler blocks a fetch for anything else.
  - `docs/RIGHTS.md` is generated from this registry and the data-rights registry
    (`npm run rights:doc`). A test fails if it drifts.
- **Starting posture**: 511NY, NJDOT/511NJ and port-approach sources are all **`LINK_ONLY`**,
  and the production registry has **no cameras yet**. What was verified and what is still
  missing is recorded per source in RIGHTS.md.
- **Images are proxied and cached server-side**. `GET /cameras/:id/still` returns the image
  and its timestamp together as `CAPTURED` (the source's Last-Modified) or `RETRIEVED`, so no
  image can leave without its time.
  - Each camera is fetched at most once per refresh interval across all API instances
    (single-flight in-process plus a lease in the shared cache).
  - Each source's rate limit is honoured, and every fetch is metered (`cameras`).
  - An image older than `cameras.maxImageAgeSeconds` is `STALE` and not shown.
  - Devices never poll a source: a load test shows 1 device and 300 devices cause the same
    number of upstream fetches.
- **Conditions** next to a camera are the nearest report from our (rights-cleared, fresh)
  traffic feeds, in the agency's words with time and attribution. Nothing is shown when nothing
  is reported: silence is never presented as "all clear".
- **In the app**:
  - In planning, **Cameras on route** lists cameras along the corridor, nearest first, and
    filters by highway / bridge / tunnel, interchange / bottleneck and port approach. Know
    Before You Go lists the cameras ahead.
  - Authorized cameras show their image with its timestamp in large type. Link-out cameras
    show name, location and conditions, plus **Open official camera page**, with no image.
- **One parked-only gate** (`apps/mobile/src/safety/parkedGate.tsx`) is used by cameras,
  previews, uploads (reports), sponsored content, the stops directory (Phase 12) and profile
  editing:
  - A gated surface is open only while the phone reports the truck **parked**. Unknown motion
    counts as moving.
  - An active navigation session that isn't parked shows the navigation UI only.
  - Locked surfaces aren't mounted, so they fetch nothing.
  - A scaffold test fails if any other module decides what "parked" unlocks.

## Phase 7: live traffic, incidents and roadwork

- **One adapter interface, many state sources**: `services/api/src/providers/traffic`.
  - The traffic provider offers `getIncidents(area)`, `getRoadwork(area)`,
    `getSpeeds(route_corridor)` and `getAlerts(area)`. They all return the shared
    `TrafficItem`, which carries its type, location, severity, description, source,
    `published_at` and `expires_at`.
  - **511NY** reads v2 events. **511NJ** reads the public incident and construction RSS
    feeds.
  - A new state (Washington DOT is the documented example) is **one adapter file plus one
    `traffic.feeds` config entry**. Adapters load by name, and a test proves this with a
    stand-alone mock-state file.
- **One polling worker** (`npm run worker`; the `worker` service in compose):
  - It makes every feed call, server-side, into the shared cache. Requests only read the
    cache: never per driver, never from devices.
  - A lock in Redis keeps it to one poller. Each feed's **published rate limit** is enforced
    (511NY: 10 calls per 60 s), and every call is metered.
- **Freshness:**
  - every item shows its source timestamp;
  - a feed with no successful poll for `traffic.feedStaleSeconds` is **STALE** (ops:
    `GET /traffic/feeds`), and its items are withheld everywhere;
  - items past their planned end, or cleared from the feed, disappear.
- **In the app:**
  - route cards list the traffic on each route, with time, attribution and the agencies'
    disclaimer;
  - while driving, only **severe** items ahead are shown (banner plus one voice warning);
    there is no feed to browse;
  - "Find a way around" requests a **new route avoiding the item**. It's passed to Valhalla
    as `exclude_locations`, which was verified on 3.9.1. That route is safety-validated like
    any other and **offered**: the driver takes it or keeps their route. Nothing changes
    silently.

## Phase 6: toll estimates

- **Provider abstraction:** `services/api/src/providers/tolls`.
  - `TollProvider.estimate(route_geometry, truck_profile, departure_time)` returns a quote with
    `per_segment` amounts, which must sum to `total`.
  - `TollService` adds `computed_at` and `cache_key`.
  - Providers live in a registry. A second vendor is one adapter that passes
    `test/toll-provider.contract.ts`, plus a config value (`providers.tolls`).
- **Tollsmart:** wired and configured, but it reports "toll estimate unavailable" until its
  request format is implemented. That format is only in the Developer Console PDF, available
  after registration, and we don't guess vendor APIs. Verified terms are in
  `docs/COSTS.md` §3b and `docs/RIGHTS.md`.
- **Cost discipline:**
  - tolls are calculated at planning time only;
  - they're cached by (route geometry hash, truck pricing fingerprint, departure bucket),
    **only where the source's terms allow** it (Tollsmart's don't);
  - every call is metered per day, with an alert threshold on `/meter` (ops);
  - a failing provider is backed off.
- **Display:** "Tolls ≈ $X (estimate, as of 1:00 PM)" on the route card and on Know Before
  You Go, or "Toll estimate unavailable". A toll failure **never** blocks routing.
- **Privacy:** toll estimates are **opt-in** on the device. The disclosure names the provider
  and what is sent, as Tollsmart's terms require. Reroutes never request tolls.

## Phase 5: verified road data and route safety validation

- **Data:** `data/restrictions`, built by `scripts/restrictions.ts` from official sources in
  priority order:
  - FHWA NBI (NYSDOT / NJDOT bridge inventory);
  - NYC DOT Citywide Low Bridges;
  - reviewed driver reports;
  - OSM tags.

  Every record carries provenance and a confidence level. Versions are immutable and
  reproducible, and old ones stay on disk for replay. The current version has 3,483 records.
- **Validation:** `PASS`, `PASS_WITH_WARNINGS` or `REJECT`:
  - unknown clearance or an unknown posted weight is `REJECT`;
  - alternates are tried in order, then `NO_VERIFIED_SAFE_ROUTE` with the hazards listed;
  - every validation is logged with its dataset version and replayable (`POST /safety/replay`).
- **Release gate:** `make golden` runs the golden corpus (100%), the fuzz test, and the safety
  and replay tests. It is CI job `safety-gate`.
- **Driver reports:** filed from a parked truck only. They go to a review queue and change
  validation only when they ship in a new dataset version; the reporter is then acknowledged in
  the app's Reports tab.
- **Biggest limitation:** state DOT and NYC points have no road geometry, so matching is
  direction-agnostic and over-rejects, for example a truck on a bridge deck above a low
  underpass. Conflating structures with OSM road geometry fixes this; it's blocked on the OSM
  extract download.
- Full details: `docs/SAFETY.md`.

## Phase 4: routing and turn-by-turn

- **Engine:** self-hosted Valhalla 3.9.1 with reproducible, dated tile builds, either through
  Docker or through local `pyvalhalla` (see `services/routing/README.md`). Truck preferences are
  set in config (`routing.truckCosting`, `routing.alternates`).
- **Proof:** `make routing-it` runs a real Valhalla on a synthetic network with a low bridge, a
  no-trucks road and a weight limit. It checks that the engine and our API route around each one.
- **App:**
  - Long-press the map to set a destination. The app gets truck-safe routes from the API,
    starting from the current GPS fix.
  - Pick a route and press Start. Turn-by-turn shows a maneuver banner, the distance to the
    turn, and the remaining time and distance.
  - If the driver stays off route long enough, the app reroutes from where they are.
  - The trip ends with an arrival screen.
- **Tuning:** thresholds (off-route distance and confirm time, arrival radius, announcement
  distances, GPS accuracy cut-off, reroute rate limit) live in `apps/mobile/src/config`.
- **Shared code:** snapping GPS to the route uses the same geometry code
  (`packages/shared/src/geometry.ts`) that the API uses to match restrictions to a route.
- **Not in Phase 4 yet:**
  - Address search: it needs a geocoder, which is a metered provider we haven't chosen.
  - Spoken voice: announcements are produced and shown on screen, and a text-to-speech engine
    plugs into `NavProvider`'s `announce`.
  - (Truck profile editing landed with the profiles work — see [Truck profiles](#truck-profiles).)

### Environments

| `DRAYVISION_ENV` | Providers | Rights | Monthly budget guard rail |
|---|---|---|---|
| `test` | all mocked | unverified allowed | none |
| `dev` | MapTiler + Valhalla; rest mocked | unverified allowed | $50 |
| `pilot` | all live | **verified only** | $2,500 (top of the preliminary planning range; see COSTS.md) |
| `prod` | all live | **verified only** | none yet: prod refuses to start until it is set from the pilot's actuals (weekly cost reports) |

## Known scaffold limits

- In the dev stack Valhalla runs only under the `routing` profile, because it needs built tiles
  first. The pilot / prod stacks always run it (`make pilot-up` checks the graph exists).
- MapTiler proxy use needs MapTiler's written approval before pilot (see `docs/COSTS.md` §3a).
  Until then, pilot/prod must use `TILE_DELIVERY=direct` or `TILE_SOURCE=self-hosted`.
- Account sign-in isn't built: profiles use a dev-only `x-account-id` header, and pilot/prod
  answer `501` for account endpoints until it is.
- `data/facilities` ships **empty on purpose**: no unverified data goes in.
  `data/restrictions` holds only sourced records (see its README), and `data/test-routes` only
  cases with evidence.
- Phase 13: hosting, database and monitoring aren't priced (`budgets.fixedMonthlyUsd` is null), so
  budget fractions count metered provider spend only until they are.
- Phase 13: backups stay on the worker's `backups` volume; copying them off the host is not built.
  Contribution photos (the `contributions` volume) are not in the database dump.
- Phase 13: alerts go to a generic JSON webhook; no paging service is chosen.
- Destination search only knows facilities in our directory (no geocoder is chosen). With
  `data/facilities` empty, the pilot can preview nothing until facilities are added with
  evidence.
- Mapillary attribution is text ("© Mapillary") until the official logo asset is added. Their
  terms ask for the logo when we serve images from our servers.
- The Google Street View fallback is off in pilot until Google confirms in writing that serving
  its images through our API (keys never on devices) is allowed.
- Phase 10 photos are refused until a face / plate detector is chosen (vendor or model, licence,
  price and measured accuracy on real port photos). The fixture detector is test-only, and boot
  refuses it elsewhere.
- Driver contributions answer `451` in pilot / prod until the contributor licence is in our Terms
  and counsel marks `driver-contributions` verified.
- `data/no-photo-zones` ships empty: each zone needs a published source (military installations,
  secure terminal areas, an upheld operator request).
- `data/ports/terminals.json` ships empty: each NY/NJ terminal needs its published gate hours,
  moves and process checked against the terminal's own pages, with a date (see its README).
  No terminal status feed is integrated: none has verified display rights, so each terminal's
  own page is a link only.
- Port trip sharing runs while the app is in the foreground. The app asks for no background
  location, so a trip with the phone locked or the app in the background sends nothing.
- A driver who taps "arrived/cleared" and also shares the same trip by GPS can count twice in
  one estimate window. The manual-report dedupe doesn't apply to GPS trips, because GPS rows
  carry no account. The k-anonymity floor and weighting limit the effect.
- The gate-dwell heuristic measures from the first position within 800 m of the gate to the
  first within 75 m. Staging inside 800 m that isn't the gate line counts as waiting.
- Phase 12: no sponsored content is served in pilot / prod until counsel approves the advertising
  agreement and `advertiser-listings` is verified. Advertiser sign-in isn't built: the dashboard
  uses a dev-only `x-advertiser-id` header and answers `501` elsewhere.
- Phase 12: `data/services/places.json` ships empty, and OSM-derived places stay hidden in pilot /
  prod until the `osm` entry is verified and counsel answers the ODbL derived-database question.
- Phase 12 metrics count phones, not people (no sign-in): a driver with two phones counts twice.
  Sponsored events need the app's device id (requests without one aren't counted), and the
  once-per-window dedupe keeps a hashed device marker in the cache for that window.
- Phase 12: with no safety-relevant organic place and none at least 1.5× as relevant, a sponsored
  result can be first in the directory (labelled). Directory search and sponsored inquiries are
  parked only.
- The production camera registry (`data/cameras/registry.json`) has **no cameras**: the
  pilot shows none until each one is registered with its rights evidence. The 511NY camera
  inventory feed needs the 511NY key and its documentation, which are sent on approval, before
  an importer can be built.

## Phase 14 gate checklist

`npm run gate` checks every item below (`docs/GO_LIVE.md`). The boxes here are for reading; the
gate's report is the record.

- [ ] 1. Low-cost stack prototype proven: every origin–destination golden case on the real NY/NJ router, plus a written head-to-head comparison with a commercial routing provider on the same corpus
- [ ] 2. Golden corpus 100 %, including every must-reject case; every known gap of the served restriction dataset accounted for
- [ ] 3. Independent route-safety review: ≥ 50 pilot-region routes across profiles, zero critical misses
- [ ] 4. Toll spot-check: ≥ 20 pilot routes against posted / charged tolls, error rate documented
- [ ] 5. Camera rights registry audited: every embed AUTHORIZED_EMBED with evidence on file, the rest link-only
- [ ] 6. Destination Preview spot-check: ≥ 30 facilities' verified entrances confirmed, Know Before You Go correct at phone width
- [ ] 7. Port pilot live in limited beta: terminal directory verified, wait estimates with confidence labels, GPS-aggregation privacy review documented
- [ ] 8. Parked-only gate verified on real iOS and Android devices
- [ ] 9. Cost actuals from a ≥ 30-day closed beta inside the pilot budget; sustainability assessed from them plus real advertiser demand
- [ ] 10. Advertiser inventory only after the navigation + port pilot is stable
- [ ] 11. App-store compliance: location-permission justifications, privacy policy (GPS aggregation + contributed photos), distracted-driving posture

### Open work from earlier phases that the gate depends on

- [ ] Golden-route corpus (`data/test-routes`) 100 % passing, including its engine (od) cases against the live NY/NJ router
- [ ] Restriction points conflated with road geometry (no direction-agnostic over-rejection on main truck routes)
- [ ] NYSDOT / NJDOT posted-bridge weight values ingested (load-posted bridges currently reject every truck)
- [ ] Every rights registry entry in use is `verified` (pilot/prod refuse others)
- [ ] `docs/COSTS.md` planning range replaced by Phase 13 metered actuals
- [ ] Phase 13: `make pilot-up` on the pilot host brings the stack up clean; `/health` shows every data version; killing `routing` gives not-ready + an alert
- [ ] Phase 13: the worker's first backup + restore drill pass on the pilot database (the API image build, which verifies `postgresql16-client`, and a drill in the dev stack passed on 2026-12-16)
- [ ] Phase 13: `ALERT_WEBHOOK_URL` reaches whoever is on call; `budgets.fixedMonthlyUsd` set from the hosting invoice; prod budget set from pilot actuals
- [ ] Restriction dataset version stamped on every route and visible in `/health`
- [ ] Parked-only gate (Phase 8) verified on real devices, iOS and Android: cameras, previews, uploads, sponsored content and the stops directory are all unavailable while moving
- [ ] Every camera shown is in the camera rights registry with its evidence; `AUTHORIZED_EMBED` only with written authorization on file
- [ ] Mapillary: official logo shown with every image, and counsel confirms our use fits Terms §12 (commercial use) → `mapillary` rights entry verified
- [ ] Google Street View fallback: Google's written confirmation of pass-through serving (`imagery.google.proxyApprovalRef`) and counsel sign-off on the own-screen display (Terms §3.2.3(e)), or the fallback stays off
- [ ] Public Terms of Use and Privacy Policy published (Google Maps Platform requires them for Street View)
- [ ] MapTiler confirms satellite (hybrid-v4) is included on our plan; satellite raster requests show up in the tile meter
- [ ] On real iOS and Android devices: Google Street View images are not kept in the image cache (`no-store` / `cache: 'reload'`)
- [ ] Phase 10: a face / plate detector is chosen and its recall measured on real port photos (target agreed with counsel); `contributions.redaction.detector` set
- [ ] Phase 10: contributor licence in the published Terms → `driver-contributions` verified; App Store / Play privacy labels list photos and precise location
- [ ] Phase 10: no-photo zones sourced (military installations near the port, secure terminal areas)
- [ ] Phase 10: on real devices, the camera never opens while moving or inside a no-photo zone
- [ ] Phase 12: advertising agreement approved by counsel → `advertiser-listings` verified; advertiser sign-in built (dashboard answers 501 until then)
- [ ] Phase 12: organic directory places sourced (`data/services`), `osm` verified and the ODbL derived-database question answered
- [ ] Addendum v1.3: on iPhone SE, 13 mini, 15 and 15 Pro Max simulators (375 / 393 / 430 pt): drag and tap reach all three sheet heights, locate follows the sheet, a tab switch opens peek to half, VoiceOver reads every icon-only control, the app launches with a light status bar on navy; nothing sits under the island, home indicator or rounded corners
- [ ] Addendum v1.3: voice search decided (on-device speech or a vendor, with a privacy review), or the button removed
- [ ] Phase 12: free-model assessment made from real numbers (`GET /metrics/summary`: active drivers, repeat usage, verified advertiser demand) and recorded in `metrics.freeModelAssessment`
