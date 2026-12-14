# data/rollout — where turn-by-turn may run (Phase 14)

Three versioned files the API reads at boot and re-reads every `rollout.reloadSeconds` (30 s), so
a change in the deployed checkout takes effect without a restart. Schemas:
`packages/shared/src/rollout.ts`. Procedure and evidence: `docs/GO_LIVE.md`.

| File | What it holds | Ships |
|---|---|---|
| `coverage.json` | Covered **corridors** (closed beta onwards) and launched **regions** (pilot onwards). Turn-by-turn runs only on routes that stay inside them. Every entry names its golden-corpus cases, reviewer, review date and evidence; a region also names its DOT feed(s) and restriction source(s). | empty: every route is planning-only until a corridor is verified and listed |
| `pullbacks.json` | Safety pull-backs: a corridor, area, coverage entry, hazmat routing or everything goes back to planning-only. A pull-back is lifted only with the explanation, the dataset / corpus fix and the re-passed gate items. | empty |
| `camera-audit.json` | Audited AUTHORIZED_EMBED cameras. An embed camera without a matching audit (same source and rights evidence) is served link-only. | empty: every camera is link-only |

Rules the API enforces:

- Invalid at boot → the API does not start (`/health` 503, CONFIG).
- Invalid or unreadable while running → **every** route is planning-only and a
  `ROLLOUT_DATA_INVALID` alert is raised, until the file is fixed.
- A pull-back whose `coverage_id` does not exist is an error, not a no-op.
- A pull-back reaches trips already under way at their next navigation poll:
  `POST /traffic/corridor` carries the decision for the route ahead, and the app ends turn-by-turn
  out loud.
- Nothing here is ever filled in to make a check pass: an entry is added only with its evidence.
