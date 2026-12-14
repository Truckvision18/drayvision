# Restrictions (Phase 5)

This folder holds the verified road-restriction data that the safety layer checks **every** route
against, independently of the routing engine. Read `docs/SAFETY.md` first.

> **Known gap:** this data is incomplete. Absence of a restriction record is NOT evidence that a
> road is safe for the driver's truck. OSM coverage of bridge clearances and truck restrictions
> in particular is incomplete.

## Layout

- `sources.json`: the pilot region's sources, in priority order.
- `manifest.json`:
  - `datasetVersion` is the version the API serves;
  - `versions[]` lists every version with its file, sha256 and record count.
- `versions/<version>.json`: **immutable** dataset versions (`RestrictionDatasetSchema` in
  `packages/shared`). Each file holds the region, its bbox, the sources (with the raw input
  sha256s and notes on what couldn't be used), the `known_gaps` and the records, one per line.
  - Old versions stay here so any past route decision can be replayed against the exact data
    that judged it (`POST /safety/replay`).
- Raw downloads go in `data/raw/restrictions/<date>/`, which is git-ignored. They are never
  committed.

The API refuses to boot in these cases:
- a file doesn't match its manifest sha256;
- a record fails the schema (**a record without full provenance is not a verified record**);
- an id is duplicated;
- in pilot / prod, the dataset is empty (`safety.requireRestrictionData`).

## Rebuilding

```bash
make restrictions-fetch DATE=2026-11-30                          # → data/raw/restrictions/2026-11-30 (+ raw-manifest.json)
make restrictions-build RAW=data/raw/restrictions/2026-11-30 PUBLISH=1
make golden                                                      # the release gate must still pass 100%
```

Same raw files + same date give a **byte-identical** version file with the same version id,
`<date>.<sha256 prefix of the content>`. Any content change gives a new version. Commit the new
version file and the manifest together.

Optional inputs to `scripts/restrictions.ts build`:
- `--osm <restr.geojsonseq> --osm-date YYYY-MM-DD`: OSM tags exported from the dated extract
  (the commands are in `services/api/src/safety/ingest/osm.ts`).
- `--reviewed <export.json>`: driver reports accepted by a reviewer, from
  `GET /review/hazard-reports/export`.

## Sources (verified against the publishers on 2026-11-30)

### 1. FHWA National Bridge Inventory: state DOT data (HIGH)

Source: `https://www.fhwa.dot.gov/bridge/nbi/2025/delimited/{NY25,NJ25}.txt`. These are the
bridge inventories NYSDOT and NJDOT submit to FHWA. The files are comma-separated with a
single-quote text qualifier, one row per structure. FHWA shows a 23 U.S.C. §409 notice before
download.

The adapter is `services/api/src/safety/ingest/nbi.ts`. Items and meanings come from FHWA's
Recording and Coding Guide (FHWA-PD-96-001):

| NBI item | Column | Meaning | Becomes |
|---|---|---|---|
| 54A / 54B | `VERT_CLR_UND_REF_054A` / `VERT_CLR_UND_054B` | Reference feature (H highway · R railroad · N neither) / minimum vertical underclearance, m (99.99 = ≥ 30 m) | `LOW_CLEARANCE` under the structure. When R is coded with a highway also beneath, the value is a lower bound. A missing value, or N with a highway beneath per 42B, is `UNKNOWN_CLEARANCE` |
| 42A / 42B | `SERVICE_ON_042A` / `SERVICE_UND_042B` | Type of service on / under | Whether trucks can be on or under it (highway under: 1, 4, 6, 8) |
| 53 | `VERT_CLR_OVER_MT_053` | Minimum clearance over the bridge roadway, m | `LOW_CLEARANCE` on the deck (through trusses) |
| 41 | `OPEN_CLOSED_POSTED_041` | A, B, D, E, G, K, P, R | P → `UNKNOWN_WEIGHT_LIMIT` (the posted limit isn't in the NBI); K or G → `CLOSED`; B, D, E, R → `ADVISORY` |
| 16 / 17 | `LAT_016` / `LONG_017` | DDMMSSss / DDDMMSSss; all zeros is acceptable coding | Location. Minute-only precision widens the radius by 1.9 km; no coordinates means the structure can't be matched (counted in the notes) |
| 49 | `STRUCTURE_LEN_MT_049` | Structure length, m | Added to the match radius |
| 90 | `DATE_OF_INSPECT_090` | Last inspection (MMYY) | `source_date` |

Item 10, the inventory route's minimum vertical clearance, is **not** used. For multiple
openings it codes the greatest of the minimum clearances.

### 2. NYC DOT Citywide Low Bridges: municipal list (MEDIUM)

NYC Open Data dataset `rn6h-i66u` links to NYC DOT's KML at
`https://www.nyc.gov/html/dot/downloads/misc/lowbridges_citywide_data_71309.kml`. The document
is named "NYC Low Bridges 7-13-2009".
- It covers low clearances on the limited-access highway system.
- Its fields are BRIDGE, Highway, BRIDGE_CLEARANCE_FEET/INCHES, per-direction feet/inches
  (0 = not given), Bridge Owner and Borough.

We take the lowest value given. Because the data is from 2009, any "fits" verdict that rests
on it is a warning. The adapter is `ingest/nycLowBridges.ts`.

### 3. Reviewed driver reports (MEDIUM / LOW)

These are accepted reports from the review queue, carrying `REVIEWED_DRIVER_REPORT` provenance.
See `docs/SAFETY.md`.

### 4. OSM tags (LOW)

These come from the dated extract (`ingest/osm.ts`). **Not in the current version:** the extract
download from Geofabrik is blocked in this build environment.

## Not yet ingested (known gaps)

- **NYSDOT posted-bridge weight values** are on the Posted Bridges map at `gis.dot.ny.gov`.
  Until they are ingested, NBI load-posted bridges reject every truck.
- **NJ posted weight values.** No machine-readable source has been identified yet.
- **Parkway-wide commercial-vehicle bans** for NY and NJ. NYC DOT publishes these as a PDF map
  only.
- Hazmat tunnel and bridge restrictions.
- Municipal low-clearance lists outside NYC: Newark, Jersey City and others.
