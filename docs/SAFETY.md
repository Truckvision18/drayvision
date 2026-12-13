# Route safety validation (Phase 5)

The safety layer (`services/api/src/safety`) is why DrayVision can be trusted with a commercial
vehicle. It sits between the routing engine and the driver, and it can veto any route.

**Order of authority:** Safety Validation > Routing Engine > Map Display. No route, alternate or
reroute reaches the driver without passing this layer.

## Known gap, stated plainly

> **Restriction data is incomplete. Absence of a restriction record is NOT evidence that a road
> is safe for the driver's truck.**

- OpenStreetMap bridge-clearance and truck-restriction coverage is incomplete. OSM tags are the
  lowest-confidence source, and they can never clear a route on their own.
- Official inventories only list the structures their owners report. Structures with no
  coordinates, private structures and temporary works can be missing.
- A `PASS` means "no record in this dataset version affects this truck". It does not mean
  "this road is safe".

This statement appears in four places:
- on every `SafetyResult` (`notice`);
- in every dataset version (`known_gaps`);
- in the app (the "no verified safe route" screen and its footer);
- here.

## validate(route, truck_profile) → SafetyResult

`validateRoute` (`validate.ts`) checks every segment of the route against the restriction
dataset version the API serves. There are exactly three outcomes:

| Outcome | When |
|---|---|
| `PASS` | No matched record affects this truck. |
| `PASS_WITH_WARNINGS` | Only known, non-critical issues, listed for the driver. |
| `REJECT` | Any unresolved critical hazard (below). |

A record is judged **CRITICAL** (`judge.ts`) when:
- clearance is below the truck's height + `safety.clearanceMarginM`;
- the record is `UNKNOWN_CLEARANCE`: a structure we know about with no verified clearance. This
  rejects even a short truck;
- a weight limit is below the truck's weight + `safety.weightMarginKg`;
- the record is `UNKNOWN_WEIGHT_LIMIT`: a load-posted structure whose posted limit isn't in our
  data;
- it is a truck prohibition: `NO_TRUCKS`, `PARKWAY`, or `CLOSED`;
- a length, width or axle limit is below the truck's;
- it is a hazmat restriction covering a class the truck carries.

A record is judged a **WARNING** when:
- clearance is within `safety.clearanceWarnBandM` of what the truck needs;
- a "fits" verdict rests only on a record below `safety.minConfidenceToClear` (default
  `MEDIUM`, so OSM alone never clears);
- a "fits" verdict rests on source data older than `safety.staleSourceDays`;
- the record is an `ADVISORY`.

Every margin and threshold is in config (`services/api/config`).

Every finding names its source, so the driver and the log can see where it came from:
`source_name`, `source_date`, `dataset_version` and `source_record_id`.

### Which records does a route meet? (`match.ts`)

- **Line records** carry the restricted stretch of road, for example an OSM way. The route must
  travel *along* it, for at least `min(lineMatch.minCoverageM, minCoverageFraction × length)`.
  Crossing the line, or passing over it on a bridge, is not a match.
- **Point records** are a structure's location with no road geometry (NBI, NYC DOT). Any route
  within the record's `match_radius_m` matches, in either direction.
  - For NBI records the radius is the base radius plus the structure length, because FHWA's
    point "may be the beginning of the bridge".
  - This is deliberately conservative. It never misses a route that goes under the structure,
    but it also rejects a truck driving *on* the bridge deck above a low underpass, and near
    long viaducts it rejects a lot. In the pilot bounding box, 115 structures longer than
    300 m have underclearance below 4.6 m.
  - **The fix is to conflate NBI structures with road geometry (the OSM extract)**, so each
    clearance becomes a line record on the road beneath. The matcher already supports this.
    It is blocked until the dated OSM extract can be downloaded (see
    `services/routing/README.md`).
- A grid index makes matching fast. The fuzz test checks it against a brute-force reference.

## REJECT → alternates → "no verified safe route found" (`select.ts`)

1. The engine proposes up to 1 + `routing.alternates` candidates, best first. Every one is
   validated (and logged).
2. `REJECT`ed candidates are never offered, not even "with a warning". `rejected[]` carries no
   geometry, so there is nothing a client could draw.
3. The first candidate that isn't `REJECT`ed becomes `routes[0]`, and
   `primary_rejected: true` says an alternate was promoted.
4. If every candidate is rejected, `outcome: NO_VERIFIED_SAFE_ROUTE`, `routes: []`, a
   plain-language `message`, and `blocking_hazards[]`: each hazard, why it blocked, its source
   and date, and which candidates it blocked.
5. Reroutes go through the same path. On the device:
   - `displayable()` and the nav reducer refuse anything `REJECT`ed or validated for another
     truck or profile version;
   - a refusal is never cached on the device, so "Try again" always asks the server.

Tolls are only priced for candidates that weren't rejected.

## Every validation is logged and replayable (`log.ts`, `service.ts`)

- Each validation, pass or reject, is recorded under its `route_id` and `validation_id`. The
  record holds:
  - the exact geometry;
  - a snapshot of the truck's dimensions (profile id and version);
  - the restriction dataset version;
  - `config.safety` at the time;
  - the full result.
- It is stored in Postgres (`safety_validations`, migration `004_safety.sql`), or in memory in
  dev.
- **If the log can't be written, the route is not served** (`503 SAFETY_LOG_UNAVAILABLE`). A
  route without an audit trail can't be replayed.
- `POST /safety/replay {validation_id}` (ops) re-runs the validation against the **same dataset
  version** (old versions stay on disk), with the same geometry, dimensions, config and clock.
  It reports `identical: true|false`. A version that is no longer on the server answers
  `409 DATASET_VERSION_UNAVAILABLE`; the server never guesses.
- `GET /safety/validations?route_id=` (ops) lists every validation for a route.
- The route decision is also written to the structured log, keyed by route id, validation ids
  and dataset version.

## Restriction datasets (`data/restrictions`)

Sources are ingested in priority order. Every record carries provenance:
- source;
- source date;
- dataset version;
- source record id;
- retrieval time;
- URL;
- rights id;
- a confidence level.

| Priority | Source | Kind | Confidence | What we use |
|---|---|---|---|---|
| 1 | FHWA National Bridge Inventory, NYSDOT and NJDOT submissions (2025 delimited files) | `STATE_DOT` | HIGH | Underclearance (items 54A/54B, 42B), clearance over the deck (53), posted / closed status (41) |
| 2 | NYC DOT Citywide Low Bridges (KML, 2009-07-13) | `MUNICIPAL` | MEDIUM | Clearance on limited-access highways, the lowest of the overall and per-direction values |
| 3 | Driver reports, after review | `REVIEWED_DRIVER_REPORT` | MEDIUM / LOW | The verified record a reviewer attached |
| 4 | OSM tags from the dated extract | `OSM` | LOW | `maxheight` and `maxheight:physical`, `maxweight`, `maxlength`, `maxwidth`, `hgv`, `hazmat`, untagged tunnels |

Field definitions, URLs and dates were verified against the publishers on 2026-11-30; details
are in `data/restrictions/README.md`.

**Not yet ingested:**
- NYSDOT's posted-bridge **weight values**, served from `gis.dot.ny.gov`, a host this build
  environment can't reach. Until they are, load-posted bridges are `UNKNOWN_WEIGHT_LIMIT` and
  reject every truck.
- Parkway-wide commercial-vehicle bans. These come only from OSM `hgv` tags and the engine.
- Hazmat tunnel rules.
- OSM, because the extract download is blocked.

## Golden-route corpus (`data/test-routes`)

These are hand-built pilot-region cases with known correct outcomes, each grounded in a named
dataset record:
- must-pass cases;
- must-reject cases (low clearance, unknown clearance, load-posted, closed);
- cases where a tall rig must reject while a 12′ box truck passes.

`make golden` runs:
- the corpus (which must pass 100%);
- the fuzz test (no PASS route violates a verified restriction);
- the safety, replay and pipeline tests.

CI runs it as the `safety-gate` job on every change (`.github/workflows/ci.yml`), and release
tags depend on it. **A failure blocks release; it is not a warning.** Make `safety-gate` a
required status check in the repository's branch protection.

The corpus's origin → destination cases need the NY/NJ engine. They run in `make routing-nynj`
and the manual `nynj-routing` workflow.

## Driver hazard reports: input, not truth

- Drivers report a wrong clearance, a missing restriction or an unsafe instruction **from a
  parked truck only**:
  - the app gates the form on the motion gate;
  - the API refuses anything but `vehicle_state: PARKED` (`409 REPORT_NOT_PARKED`);
  - reports are rate-limited per account per day (`hazardReports.maxPerAccountPerDay`).
- Each report goes to a review queue:
  - `GET /review/hazard-reports` lists it (ops);
  - `POST /review/hazard-reports/:id` accepts it, with the verified record to add, or rejects
    it with a reason that is shown to the driver.
- **Nothing changes live validation until an accepted report ships in a new dataset version.**
  The path is: `GET /review/hazard-reports/export`, then
  `scripts/restrictions.ts build --reviewed`, then deploy. The record carries
  `REVIEWED_DRIVER_REPORT` provenance: the report id, the review date and the evidence.
- When the API boots on a dataset containing the record, the report becomes `SHIPPED` and the
  reporter sees: "your report was verified and is now part of DrayVision's safety checks".

## Where turn-by-turn may run (Phase 14)

Safety validation decides whether a route may be **shown**. The rollout decides whether it may be
**guided**. These are separate decisions, and the rollout never overrides a `REJECT`.

- **Every route carries `guidance`.** It is `TURN_BY_TURN` only when the whole route stays inside
  verified coverage (`data/rollout/coverage.json`) and no active pull-back touches it. Otherwise
  it is `PLANNING_ONLY`, with the reason and the words the driver sees.
  - Coverage means covered corridors in the closed beta, and launched regions from the pilot on.
  - A planning-only route is planned, previewed and explained, but never guided.
  - A route without a decision is planning-only. A missing decision never means go.
- **A critical safety miss gets pulled back.** It goes in `data/rollout/pullbacks.json` with a
  scope: everything, a coverage entry, a corridor, an area, or hazmat routing.
  - The API re-reads the file every 30 s, with no restart.
  - New routes and reroutes the scope touches are planning-only at once.
  - Trips already under way end turn-by-turn at their next navigation poll (≤ 60 s), and the
    driver is told out loud.
- **Lifting a pull-back needs all three:** the miss explained; the dataset or corpus fixed, with a
  golden case added so a release that repeats the miss is blocked; and the gate items it touched
  re-passed.
- **Unreadable rollout data fails closed.** Every route is planning-only, trips under way end, and
  a `ROLLOUT_DATA_INVALID` alert fires until the file is fixed.

Procedure and evidence: `docs/GO_LIVE.md`.
