# Routing (Phase 4): self-hosted Valhalla

The routing engine **proposes** truck routes. It does not declare them safe. Every candidate it
returns, whether primary, alternate, initial or reroute, is validated by the safety layer
(`services/api/src/safety`, Phase 5) before any driver sees it.

DrayVision runs its own **Valhalla 3.9.1**, in Docker, over a graph built from a **dated**
OpenStreetMap extract of the pilot region only: the NY/NJ metro and the Port of New York and
New Jersey, not the whole US.

## 1. The graph: dated extract → reproducible tiles

```bash
make extract DATE=2026-11-01                     # → extracts/nynj-metro-2026-11-01.osm.pbf + manifests/nynj-metro-2026-11-01.json
make tiles EXTRACT=services/routing/extracts/nynj-metro-2026-11-01.osm.pbf SHA=<sha256 from the manifest>
make up-routing                                  # Valhalla in Docker serving those tiles; restarts the API on them and waits until it's ready
curl localhost:8080/health                       # data_versions.routing_graph = 2026-11-01, routing = up
```

**Extract** (`fetch-extract.sh`, region defined in `regions/nynj-metro.json`):
1. Downloads Geofabrik's **dated** New York and New Jersey extracts for that day
   (`new-york-YYMMDD.osm.pbf`, …) and verifies each one against Geofabrik's `.md5`.
2. Merges them and clips to the region bbox with osmium (complete ways).
3. Writes the extract to `extracts/`. Extracts are data, so they're git-ignored and never
   committed. It also writes `manifests/<region>-<date>.json` with the input md5/sha256s and
   the output sha256. **The manifest is committed: it is the build's provenance.**
4. Running it again for the same date must reproduce the recorded sha256, or the script fails.

**Tiles** (`build-tiles.sh`). For the same extract you get the same tiles, byte for byte.
- The Valhalla image is pinned **by digest** (`valhalla-scripted@sha256:6238…6956` = 3.9.1).
  `requirements.txt` pins the identical `pyvalhalla==3.9.1` for the local builder.
- Nothing is downloaded during a build: no time-zone DB and no default-speeds file. (Time
  zones only matter for time-dependent routing, which we don't request yet. Re-enabling them
  means pinning that dataset too.)
- No tarball (tar headers carry mtimes). Tiles are served from the tile directory.
- Service limits come from the versioned `valhalla-overrides.json` (currently
  `max_alternates: 3`).
- The build records `tilesSha256`, a hash over every tile's sha256 sorted by path. Pass it back
  (`build-tiles.sh <pbf> <extract-sha> <tiles-sha>`) to prove a rebuild is identical; the
  script fails if it isn't.

**Verified so far:**
- Rebuilds are byte-identical across thread counts (1 vs 4).
- The Docker and local builders produce identical tiles.
- The build machine's clock doesn't matter: building with the clock faked to two different
  dates gave the same `tilesSha256`. Valhalla 3.9.1 doesn't embed the build date in tiles.

`data-version.json` (written by the build, read by the API) records the region, extract date,
both checksums and the engine. **Every route's `data_versions` carries:**
- `routing_graph`: the extract date;
- `routing_region`;
- `routing_engine` (e.g. `valhalla 3.9.1`).

The served container binds to **127.0.0.1 only**. The API is the engine's only client, and
devices never call it directly (a repo test fails if the app mentions an engine).

## 2. What `/route` gets from the engine

The full `TruckProfile` goes into Valhalla truck costing: height, width, length, weight
(tonnes), axle count and hazmat. Preferences such as highways, tolls, living streets and top
speed come from config (`routing.truckCosting`). Each candidate returns:
- the geometry;
- turn-by-turn maneuvers, each with instruction text, voice text, a type (from the shared
  `ManeuverTypeSchema`), street names, distance and duration;
- **per-segment `toll` and `ferry` flags** (Valhalla's per-maneuver flags), plus route-level
  `has_toll` / `has_ferry`;
- total distance and duration.

**Up to 3 alternates** are requested (`routing.alternates`; the engine cap is
`max_alternates: 3`, raised from Valhalla's default of 2). If the safety layer rejects the
engine's primary, the best safe alternate is promoted. `/route` reports it as
`primary_rejected: true` with `routes[0].candidate_index > 0`, instead of failing the driver.

## 3. Caching identical requests

`/route` caches the expensive, driver-independent part: the engine's candidates, their safety
results and toll pricing. The cache key is:
- origin and destination, rounded to `routing.cacheCoordDecimals` (5 ≈ 1 m: identical requests);
- the **profile fingerprint**: the routing-relevant content of the exact profile version. Many
  drivers with the same truck share an entry, and any routing-relevant edit changes the key;
- every **data version** (graph, region, engine, restrictions, rights registry);
- the **departure bucket** (`routing.departureBucketSeconds`).

The TTL is short (`cache.ttlSeconds.route`). Concurrent identical requests share one
computation (single-flight). Each response is still stamped with the requesting driver's own
profile id and version, and toll estimates are issued per driver from the shared pricing.

## 4. The engine interface: swapping to GraphHopper

GraphHopper is the documented fallback if Valhalla truck costing proves inadequate in Phase 14
validation. **It is not built.** Swapping is a config + adapter change, not a rewrite:

1. Write `services/api/src/providers/graphhopper.ts` implementing `RoutingProvider`
   (`services/api/src/providers/types.ts`):
   - `route()` returns `EngineRoute[]` (the shared `EngineRouteSchema`), best first, honouring
     `req.alternates`;
   - `NoRouteError` when nothing is truck-legal;
   - `status()` reports the graph version;
   - `capabilities.profileFields` must cover all six profile dimensions. Map them into
     GraphHopper's truck profile / custom model: height, width, length, weight, axle load or
     count, and hazmat. Translate its instruction "sign" codes into `ManeuverType`.
2. Register it in `ROUTING_ENGINES` (`services/api/src/providers/index.ts`). Until then,
   `providers.routing = graphhopper` fails at boot with a pointer here.
3. Run the same contract suite (`services/api/test/routing-engine.contract.ts`) and the NY/NJ
   corridor tests against it. Both engines must pass the same checks.
4. Flip `providers.routing` in config.

Nothing else changes: the safety layer, cache, tolls, `/route` contract and app are
engine-agnostic.

## 5. Tests

| Suite | Engine | Command |
|---|---|---|
| Unit: adapter mapping, registry, cache, candidates, reroutes | mocked | `make test` |
| Engine contract + golden cases on a synthetic network (low bridge, no-trucks, weight limit, toll road, ferry) | real Valhalla (pyvalhalla) | `make routing-deps` (once, in a venv), then `make routing-it` |
| **NY/NJ**: build twice (must be identical), serve in Docker, discover height-differentiated corridors in that extract (`scripts/find_corridors.py` → `fixtures/nynj-corridors.json`, with OSM way evidence), then run tall/heavy vs standard, contract, schema, data_versions, cache, reroute | real Valhalla in Docker | `make extract DATE=…`, then `make routing-nynj` |

The synthetic network checks that the engine and our wiring behave. Real-world, verified
golden routes (actual bridges and parkways, with provenance) belong in `data/test-routes/`
(Phase 5/14).
