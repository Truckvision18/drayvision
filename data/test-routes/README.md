# Golden-route regression corpus (Phase 5 / Phase 14)

`corpus.json` holds hand-built cases in the NY/NJ pilot region with **known correct outcomes**.
Each case is grounded in a named record of the restriction dataset (its `evidence`) and pinned
to complete truck profiles.

It runs in CI on every change (`safety-gate` in `.github/workflows/ci.yml`; `make golden`
locally). **It must pass 100%. A regression blocks release; it is not a warning.**

## Format (`GoldenCorpusSchema` in `services/api/src/safety/golden.ts`)

```jsonc
{
  "corpus_version": "2026-11-30.1",
  "region": "nynj-metro",
  "written_against": "<restriction dataset version the cases name records from>",
  "profiles": { "tall-40ft-container-rig": { "height_m": 4.11, "weight_kg": 36287, … } },
  "cases": [
    {
      "kind": "geometry",                 // a fixed route geometry → the safety layer's verdict
      "id": "nj4-over-grand-ave-englewood",
      "geometry": [[lng, lat], …],
      "expect": [
        { "profile": "tall-40ft-container-rig", "status": "REJECT", "critical": ["nbi-nj-0206179-under"] },
        { "profile": "standard-12ft-box-truck", "status": "PASS" }
      ],
      "provenance": { "added_by": "…", "added_at": "YYYY-MM-DD", "reason": "…", "evidence": "NBI 2025 NJ25 structure 0206179: 54B = 4.22 m" }
    },
    {
      "kind": "od",                       // origin → destination through the NY/NJ engine + safety layer
      "id": "od-grand-ave-under-nj4",
      "origin": {…}, "destination": {…},
      "expect": [{ "profile": "tall-40ft-container-rig", "offered_routes_avoid": ["nbi-nj-0206179-under"] }]
    }
  ]
}
```

- `status` is one of PASS, PASS_WITH_WARNINGS or REJECT, or `NOT_REJECT`.
- `critical` lists records that must be judged CRITICAL for that profile; `not_critical` lists
  records that must not be.
- For `od` cases, no route offered to the profile may be judged CRITICAL on the named hazards.
  It must avoid them, or the request must be refused.

## What's covered

| Kind | Cases |
|---|---|
| Taller profile rejects, standard passes | NJ 4 over Grand Ave (4.22 m); US 1&9 over E Homestead Ave (4.24 m); Arch St truss over the Passaic (4.18 m over the deck) |
| Must reject, every truck | Belt Pkwy under Francis Lewis Blvd (9′6″, NYC DOT); Cross Island Pkwy under Union Tpke (NYC DOT + NBI); NJ 21 over Dayton Ave (unknown clearance: state record contradicts itself); North Dean St (load-posted, limit unknown); Baldwin Ave (closed) |
| Must pass | US 1&9 over E Central Blvd (6.04 m); Court St truss over the Hackensack (4.80 m); a stretch with no record (PASS + coverage notice) |
| Engine (od) | Grand Ave under NJ 4; Belt Pkwy past Francis Lewis; Dayton Ave under NJ 21 |

**Geometry cases are straight lines through each structure's recorded location.** The safety
layer matches NBI and NYC point records in any direction, so the line's bearing doesn't change
the verdict. When structures are conflated with road geometry, these cases should be redrawn
along the real roads. The `od` cases then cover the engine's real paths.

## Adding a case

1. Find the record in the current dataset version: its id, source item and value.
2. Add the case, with `evidence` naming the source record and the value that makes the outcome
   correct.
3. Run `make golden`.

When a new dataset version renames or retires a record that a case names, the case fails. Fix
the case on purpose; never silently.
