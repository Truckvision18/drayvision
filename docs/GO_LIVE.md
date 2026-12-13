# Go-live gate (Phase 14)

DrayVision does **not** launch turn-by-turn truck guidance because the code is finished. It
launches when every item on this checklist is true, and `npm run gate` is the check. The gate
follows the plan's development order: prove the low-cost stack, validate commercial truck
navigation, run the NY/NJ port pilot, add previews and cameras, then open advertiser inventory.

Nothing in this repository fills in evidence. An item without evidence is **NEEDS EVIDENCE**,
never a pass. Today (2026-12-13) the gate says **NOT READY: 1 of 12 pass (2 fail, 9 need
evidence)**. That is correct: none of the real-world work below has been done yet.

- [Run the gate](#run-the-gate)
- [The checklist](#the-checklist)
- [Writing evidence](#writing-evidence)
- [Item by item](#item-by-item)
- [Rollout stages](#rollout-stages)
- [Moving to the next stage](#moving-to-the-next-stage)
- [Coverage: corridors and regions](#coverage-corridors-and-regions)
- [Safety pull-back](#safety-pull-back)
- [Free model](#free-model)
- [What the gate cannot see](#what-the-gate-cannot-see)

## Run the gate

```bash
npm run gate
```

```bash
npm run gate -- --json > docs/gate/reports/YYYY-MM-DD-gate.json
```

- The first command prints each item as **PASS**, **FAIL** or **NEEDS EVIDENCE**, with the checks
  behind it (`✓` pass, `✗` fail, `?` needs evidence). It exits `0` only when every item passes.
- `--json` prints the same report as JSON. Save the report from the run that passes: it is the
  evidence for the PILOT stage approval.
- `--evidence <dir>` reads evidence from a directory other than `docs/gate/`.
- The gate loads the **pilot** config and the data the pilot would serve: the golden corpus, the
  current restriction dataset, the production camera registry, the terminal directory, the
  facility data and the rollout files. It also reads the native permission declarations.

How an item's status is decided:

- **FAIL** if any check fails. A file that doesn't match its format fails; it never counts as
  missing.
- Otherwise **NEEDS EVIDENCE** if any evidence file is missing.
- Otherwise **PASS**.

Code: `services/api/src/rollout/gate.ts`, `scripts/gate.ts`. Tests:
`services/api/test/gate.test.ts`. They cover every threshold failing on its own, a complete
evidence set passing, a missing file never passing, and an example file never counting.

## The checklist

Item 0 is not on the spec's list. Nothing launches without it, so the gate checks it first.

| # | Item | Checked from the repository | Evidence (`docs/gate/`) | The bar |
|---|---|---|---|---|
| 0 | Rollout data & stage | `data/rollout` is valid against the served data; at least one covered corridor; no ACTIVE pull-back; the pilot config enforces coverage and camera audits; every recorded stage approval points at evidence, in order | — | all true |
| 1 | Low-cost stack proven | — | `routing-run.json`, `provider-comparison.json` | Every origin–destination (OD) golden case, per profile, ran and passed on the real NY/NJ router, on the current corpus. Every corpus case was compared with at least one commercial routing provider. The written comparison exists. |
| 2 | Golden corpus 100% | The geometry cases pass against the served restriction dataset, including every must-reject case | `known-gaps.json` (+ `routing-run.json` for the OD cases) | 100% geometry and OD; every known gap of the served dataset accounted for |
| 3 | Independent route-safety review | — | `route-review.json` | ≥ 50 routes across ≥ 2 profiles, each listed once, **zero** `CRITICAL_MISS`; the reviewer did not build the routing or safety layer |
| 4 | Toll spot-check | — | `toll-spot-check.json` | ≥ 20 routes against posted / charged tolls; the documented mean absolute error matches the entries (within 0.1 percentage points); the write-up exists |
| 5 | Camera registry audited | The production registry loads under pilot rules (an embed needs its written evidence); every embed audit still matches its camera's evidence; the pilot embeds audited cameras only | `camera-registry-audit.json` | the audit covers the current registry version |
| 6 | Destination Preview spot-check | ≥ 30 facilities with verified truck entrances in `data/facilities` | `destination-spot-check.json` | ≥ 30 facilities; each confirmed entrance is a verified entrance in the served data; Know Before You Go renders at phone width for all of them, checked down to 375 pt |
| 7 | Port pilot in limited beta | The terminal directory is not empty | `port-pilot.json` | The verified directory is the served version. Wait estimates carried their confidence labels. The GPS-aggregation privacy review is documented. |
| 8 | Parked-only gate on real devices | There is a device step for every parked-only surface in the app (`PARKED_SURFACES`) | `device-checks.json` | At least one real iPhone and one real Android phone, in a vehicle, with every step PASS and none FAIL |
| 9 | Cost actuals | The pilot budget is set; the free-model assessment is recorded | `cost-actuals.json` | A beta of ≥ 30 days. Per-driver and per-session costs follow from the totals (±1%). The 30-day-equivalent spend is within the pilot budget ($2,500/month today). Advertiser demand is recorded. |
| 10 | Advertiser inventory after the pilot | The stage (pilot and prod); the FEATURE_EXPANSION approval comes after the PILOT approval | — | closed, or opened with its approval and evidence |
| 11 | App-store compliance | iOS `NSLocationWhenInUseUsageDescription` says what location is for; Android declares fine location | `app-store.json` | An https privacy policy covering GPS aggregation **and** contributed photos. The iOS and Android justifications and the distracted-driving posture are on file. |

## Writing evidence

- **Name and format.** Each file in `docs/gate/` is named as in the table. Its format is shown in
  `docs/gate/examples/<same name>`.
- **Examples never count.** Every example carries an `"_example"` key, and the gate rejects any
  file that has one. An example copied as-is is a FAIL, not a pass.
- **Who writes it.** The person who did the work writes the evidence, about that work. Never write
  a value to make a check pass, and never copy values from an example.
- **Strict formats.** An unknown or misspelled field is an error.
- **References** (`*_ref`, `source_reports`, `actual_source`) must be an https URL or a path that
  exists in the repository. A `#anchor` is allowed. Commit write-ups and logs alongside the
  evidence, under `docs/gate/` (for example `docs/gate/logs/`, `docs/gate/destinations/`).
- **Dates** more than a day in the future fail.
- **Evidence goes stale with the data.** Evidence names the corpus, restriction dataset, camera
  registry or terminal directory version it covered. When the served version changes, the item
  fails until the work is redone on the new version.
- **No driver data.** Evidence never holds drivers' names, phone numbers, traces or photos. Device
  checks name the tester, and cost actuals are aggregates.

## Item by item

**1 — Low-cost stack proven.**
- *Routing run.* Fetch the dated NY/NJ extract and run:

  ```bash
  make routing-nynj EXTRACT=services/routing/extracts/<region>-<YYYY-MM-DD>.osm.pbf
  ```

  It builds the graph twice (byte-identical), serves it from the pinned Valhalla image, and runs
  `services/routing/test/nynj.it.test.ts`. That suite routes every OD golden case, per profile,
  through the real engine and the real restriction dataset. Save the log under `docs/gate/logs/`
  and record each case in `routing-run.json`.
- *Provider comparison.* Route the same corpus cases through at least one commercial truck-routing
  provider, record each result next to DrayVision's, and write up the differences.
- *Vendor rule.* Choose the provider only after checking its current terms allow benchmarking and
  keeping the results. Record what you verified in `docs/COSTS.md` / `docs/RIGHTS.md`, and never
  write down a price or term you haven't read in the vendor's own documents.

**2 — Golden corpus 100%.** `make golden` runs the geometry cases. The OD cases need the live
router (item 1). The served dataset lists its `known_gaps` (4 today; see the dataset's manifest
entry). Record each one in `known-gaps.json` with a disposition:
- `FIXED`: the dataset now has it.
- `MITIGATED`: the unknown-clearance rule, or another rule, covers it. Say how.
- `ACCEPTED_WITH_NOTICE`: it isn't a clearance risk in the pilot region, and drivers are told
  about it.

A gap found during the review that isn't in `known_gaps` goes into the dataset or the corpus
first.

**3 — Independent route-safety review.** The reviewer must have trucking or local knowledge and
must not have built the routing or safety layer.
- They check at least 50 pilot-region routes across at least two profiles against known
  restrictions.
- Use the routes' `validation_id`s from `/route` responses.
- A single `CRITICAL_MISS` fails the item. Pull back what it touches (below), fix the data or
  corpus, and review again.

**4 — Toll spot-check.**
- Compare at least 20 pilot routes' estimates with the posted rate table or the charged toll,
  per vehicle class. Record the source of each actual.
- Each route's error is `|estimate − actual| / actual`.
- The gate recomputes the mean of those errors and requires it to match
  `documented_mean_abs_error_pct`.

**5 — Camera registry audited.**
- Every `AUTHORIZED_EMBED` camera already needs its written evidence to load under pilot rules
  (Phase 8).
- The audit is a person checking that evidence against the authorization itself. For each embed
  they sign off, they add an entry to `data/rollout/camera-audit.json`.
- They record the whole-registry sign-off in `camera-registry-audit.json`.
- A camera without a matching audit entry is served link-only, or not shown if it has no official
  page. Any later change to its evidence voids the audit.

**6 — Destination Preview spot-check.**
- `data/facilities` is empty today, so the item fails until facilities with verified truck
  entrances are sourced (Phase 9).
- Confirm at least 30 entrances against imagery or driver reports, keeping one evidence file per
  facility.
- Open Know Before You Go for each at 375, 393 and 430 pt.

**7 — Port pilot.**
- The terminal directory is empty today, so the item fails until the NY/NJ terminals are verified
  (Phase 11).
- During the limited beta, check that every wait estimate shown carried its confidence label.
- Document the privacy review of gate-wait (GPS) aggregation.

**8 — Parked-only gate on real devices.** Drive with the app on a real iPhone and a real Android
phone, in a vehicle. Record every step in `device-checks.json`:
- *While moving:* `moving-navigation-only` (only navigation is usable),
  `moving-cameras-locked`, `moving-previews-locked`, `moving-uploads-locked`,
  `moving-sponsored-locked`, `moving-directory-locked`, `moving-profile-edit-locked`.
- *How the lock is entered and left:* `driver-says-driving-locks`, `gps-lost-stays-locked`,
  `parked-unlocks`.

A test fails if the app gains a parked-only surface without a matching step.

**9 — Cost actuals.**
- Run the closed beta for at least 30 days.
- Take totals from the Phase 13 weekly cost reports (`GET /ops/reports`) and cite them in
  `source_reports`.
- *Active drivers.* Device keys rotate each month, so a period that crosses a month boundary can
  count one phone twice. That makes cost per driver look lower than it is. Take active drivers
  from a complete calendar month (`GET /metrics/summary?month=YYYY-MM` with
  `period_complete: true`), or state the overcount in the write-up.
- *Advertiser demand.* Record real inquiries and signed advertisers, never projected ones.
- Then make the [free-model](#free-model) assessment.

**10 — Advertiser inventory.** This needs no evidence file. The stage enforces it: sponsored
content is refused below FEATURE_EXPANSION whatever the sponsored config says, and the
FEATURE_EXPANSION approval must come after the PILOT approval.

**11 — App-store compliance.**
- Publish the privacy policy (https). It must cover GPS aggregation (Phase 11 gate-wait sharing)
  and contributed photos (Phase 10).
- Record the iOS purpose string and the Play Console location declaration.
- Record the distracted-driving posture: parked-only surfaces, turn-by-turn only where cleared,
  voice and maneuver banners while moving (`docs/SAFETY.md`).

## Rollout stages

The stage is `rollout.stage` in the server config. The server enforces each stage; the app only
follows what the server decides.

| | 1. Closed beta | 2. Pilot launch | 3. Feature expansion | 4. National |
|---|---|---|---|---|
| Who | invited NY/NJ port drivers | NY/NJ public | NY/NJ public | one state at a time |
| Planning, Know Before You Go, previews | on | on | on | on |
| Turn-by-turn | only on covered **corridors** (each with golden cases and a review) | corridors + launched **regions** | same | + each state's region |
| Port intelligence | on (the limited beta of item 7) | on | on | on |
| Cameras | audited authorized feeds only; the rest link-only | same | same | same |
| Driver-contributed directory | contributions accepted and moderated | same | **promoted** (see *What the gate cannot see*) | same |
| Advertiser inventory | **closed** | **closed** | opens | open |
| Needs | — | gate passed → PILOT approval | the pilot judged stable → FEATURE_EXPANSION approval | the first state's region entry and review → NATIONAL approval |

How each stage is enforced:

- **Turn-by-turn.** Every route from `POST /route` carries `guidance`, decided per request and never
  cached: `TURN_BY_TURN`, or `PLANNING_ONLY` with a reason (`OUTSIDE_COVERAGE`,
  `SAFETY_PULLBACK`, `ROLLOUT_DATA_INVALID`).
  - On a planning-only route the app shows the route, the trip numbers and the server's reason. Go
    reads "Plan only" and does nothing, and Know Before You Go's Start is disabled.
  - A route with no decision (an old cache, an old server) is planning-only. A missing decision
    never means go.
  - A reroute that comes back planning-only ends guidance with a spoken notice.
- **Cameras.** Pilot and prod require an audit for every embed (`requireCameraAudit`), in every
  stage. That is stricter than the spec asks for in the closed beta.
- **Advertiser inventory.** It is refused below FEATURE_EXPANSION, on top of every Phase 12
  condition (verified rights, counsel-approved agreement).
- **Live environments.** Pilot and prod refuse to start without coverage and camera-audit
  enforcement, or at a stage whose approval (and every earlier approval) isn't recorded.
- **Status.** `/health` reports the stage, the coverage and pull-back versions, active pull-backs,
  audited cameras and whether advertiser inventory is open.

## Moving to the next stage

Stages move only forward through recorded approvals, in `services/api/config/pilot.ts` (and
`prod.ts`):

```ts
rollout: {
  stage: 'PILOT',
  stageApprovals: {
    PILOT: { approvedAt: 'YYYY-MM-DD', approvedBy: '<who is accountable>', evidenceRef: 'docs/gate/reports/YYYY-MM-DD-gate.json' },
  },
},
```

- **PILOT.** `npm run gate` passes. Save its `--json` report and point `evidenceRef` at it. Add the
  NY/NJ `REGION` entry to `data/rollout/coverage.json` (below). Without it, the pilot still guides
  on corridors only.
- **FEATURE_EXPANSION.** A write-up that the navigation + port pilot is stable: no open critical
  miss, no active pull-back, the cost and port numbers holding. It is dated after the PILOT
  approval. It never goes in to rush the safety gate.
- **NATIONAL.** The first new state's region entry and its review (below).

The config loader refuses a stage whose approvals are missing. The gate (item 0) also checks that
each approval's evidence exists, that the PILOT evidence is a gate report that passed, and that
the approvals are in date order.

## Coverage: corridors and regions

Turn-by-turn runs only on a route that stays inside coverage, in `data/rollout/coverage.json`.
Format: `packages/shared/src/rollout.ts`; rules: `data/rollout/README.md`. The route is sampled at
least every `rollout.sampleSpacingM` (50 m), and every sample must be covered:

- A **corridor** (closed beta onwards) is a centreline and a `buffer_m` (≤ 2 km). A sample is
  covered within the buffer of the line.
  - It names its `golden_case_ids`, which must exist in the corpus. `make golden` and the gate
    require them to pass.
  - It also names its reviewer, review date and evidence.
  - Add one only after the corridor's routes have been reviewed (item 3).
- A **region** (pilot onwards) is a ring. It names its DOT feed(s) (`dot_feed_ids`, served traffic
  feeds), its restriction source(s) (`restriction_source_ids`, sources in the served dataset) and
  its golden-corpus extension. The API refuses to start if any of them doesn't exist.
- **National expansion** goes one state at a time: one DOT adapter (Phase 7 pattern), one
  restriction dataset source, and one golden-corpus extension. Then the state's region entry and
  its review. A state does not launch because the map tiles cover it.

## Safety pull-back

A state, corridor or feature that produces a critical safety miss in production goes back to
planning-only until three things are done:

1. the miss is explained;
2. the dataset / corpus is fixed;
3. the gate items it touches are re-passed.

**Pull back.**

1. Add an `ACTIVE` entry to `data/rollout/pullbacks.json` and bump its `version`.
   - Fields: `id`, `scope`, `what_happened`, `incident_ref`, `since`, `recorded_by`.
   - `scope` is one of `ALL`; `COVERAGE` (a coverage entry: a corridor, the pilot region, a
     state); `CORRIDOR` (a line and buffer); `AREA` (a ring); or `HAZMAT` (routes for trucks
     carrying hazardous materials).
2. Update the file in the pilot host's checkout. `data/` is mounted read-only into the containers,
   so no restart is needed. The API re-reads the file within `rollout.reloadSeconds` (30 s):
   - **New routes and reroutes** that the scope touches are planning-only.
   - **Trips already under way** end turn-by-turn at their next navigation poll (at most 60 s, and
     straight away for a trip just starting). The app tells the driver out loud. This covers a
     route still cached on the phone (up to 5 minutes) too: its first poll carries the
     pull-back.
3. Check `/health`: `rollout.active_pullbacks` lists it.
   - If the edit broke the file, every route is planning-only, and trips under way end too.
     `/health` shows `rollout.data` as the problem, and a `ROLLOUT_DATA_INVALID` alert fires
     until the file is fixed. A mistyped `coverage_id` is an error, never a silent no-op.

**Lift.**

1. Explain the miss.
2. Fix the dataset or corpus. Add the golden case that would have caught it, so the corpus blocks
   any release that repeats it.
3. Re-run the items the miss touched and save the `npm run gate -- --json` report.
4. Change the entry to `LIFTED`. Add `lifted_at`, `explanation`, `fix_ref`,
   `gate_items_repassed` (item numbers 1–11) and `gate_report_ref`.
5. Keep lifted entries in the file: they are the history.

## Free model

DrayVision is free for drivers. Whether that is sustainable is **not assessed**. It may only be
assessed from real numbers, never assumed. The real numbers are:

- the cost actuals of item 9 (per active driver and per route session, from the ≥ 30-day closed
  beta);
- usage from `GET /metrics/summary` (monthly active drivers, repeat-usage rate, route sessions);
- real advertiser demand (inquiries and signed advertisers, recorded in `cost-actuals.json`).
  Advertiser inventory itself opens only at FEATURE_EXPANSION.

To record the assessment, write it up here and set `metrics.freeModelAssessment` in the pilot
config:

```ts
metrics: { freeModelAssessment: { assessedAt: 'YYYY-MM-DD', summary: '<one sentence, from the numbers>', evidenceRef: 'docs/GO_LIVE.md#free-model' } },
```

Until then, `GET /metrics/summary` says the free model is not assessed, and the gate's item 9
needs evidence.

| Assessed | By | Cost / active driver | Cost / route session | Active drivers (month) | Repeat usage | Advertiser demand | Conclusion |
|---|---|---|---|---|---|---|---|
| not yet | — | — | — | — | — | — | — |

## What the gate cannot see

These are real limits. The gate does not cover them.

- **Who is in the closed beta.** The API has no invite list. Closed-beta access is controlled by
  app distribution (TestFlight / Play closed testing). Turn-by-turn is limited by coverage either
  way.
- **"Driver-contributed directory promoted"** (stage 3). No promotion surface exists to switch on.
  Contributions are accepted and moderated in every stage (Phase 10). Promoting them is product
  work for the FEATURE_EXPANSION stage.
- **Whether a passed review was honest.** The gate checks that evidence is complete,
  self-consistent and current. It cannot check that the work was done. That is why every file
  names the person who did it.
