# NY/NJ port terminal directory (Phase 11)

`terminals.json` lists the port terminals DrayVision knows about: which port area each is in, who
operates it, its gate hours and moves **as the terminal publishes them**, and a link to its own
status page. The API loads it at startup (`ports.directoryFiles`) and refuses to start if a file
is missing or invalid. The schema is `TerminalDirectoryFileSchema` in `packages/shared/src/port.ts`.

`terminals.json` **ships empty on purpose.** We don't copy gate hours or processes from memory, a
forum or another app. Each record is added by a person who checked the terminal's own published
information on a known date, and it names that source.

## A record

```json
{
  "facility_id": "fac-<slug>",
  "port_area": "PORT_NEWARK",
  "operator": "Terminal operator, as published",
  "gate_hours": [
    { "days": ["MON", "TUE", "WED", "THU", "FRI"], "open": "06:00", "close": "18:00", "note": null },
    { "days": ["SAT"], "open": "07:00", "close": "12:00", "note": "Empty returns only" }
  ],
  "gate_info": "Published gate notes (TWIC, chassis rules, closures), or null",
  "moves": [
    {
      "id": "import-pickup",
      "direction": "PICKUP",
      "load": "LOADED",
      "label": "Import pickup (loaded)",
      "entrance_id": null,
      "process": "The terminal's published process for this move, quoted or summarised, or null",
      "appointment_required": true
    }
  ],
  "status_link": { "url": "https://…", "label": "Terminal gate status" },
  "provenance": {
    "source": "Where this came from: the terminal's published gate page, its customer advisory of <date>…",
    "source_url": "https://… or null",
    "last_verified_at": "2026-12-06T00:00:00.000Z",
    "verified_by": "who checked it"
  }
}
```

- **`facility_id`** must be a facility in the facilities table (kind `PORT_TERMINAL`), with its
  truck entrances. A terminal is a facility: navigation uses the same verified-entrance rules as
  every other destination (Phase 9). A record whose facility doesn't exist is left out of
  `GET /ports`. `GET /ports/directory` (ops) shows which records have a facility.
- **`port_area`**: `PORT_NEWARK`, `PORT_ELIZABETH`, `BAYONNE`, `JERSEY_CITY`, `STATEN_ISLAND`,
  `BROOKLYN` or `OTHER`.
- **Gate hours** are in the terminal's local time (America/New_York), 24 h `HH:MM`, as
  published. Leave the list empty when the terminal doesn't publish hours. The app then says so
  and doesn't guess.
- **Moves**: one per move the terminal's published process describes, with unique ids. `load` is
  `null` where the terminal doesn't distinguish loaded from empty. `entrance_id` names a gate
  used only for this move, and must be one of the facility's truck entrances. Navigation
  targets that gate only while it is verified (OFFICIAL or DRIVER_VERIFIED). Otherwise it
  targets the terminal's own verified truck entrance, and Know Before You Go says so.
- **`status_link`**: the terminal's own status page. The app **links** to it and never shows
  its content (LINK_ONLY). No terminal's display terms have been checked. If you are unsure
  whether a page may be linked, leave it `null` and ask.
- **`provenance`** is required. A record last verified more than `ports.staleAfterDays` (30)
  ago is labelled stale everywhere the app shows it ("…last verified <date> (<n> days ago) — it
  may be out of date"). Re-verify the record and update `last_verified_at` to clear the label.

## What does not belong here

- Wait times. Waits come only from the estimator (opt-in GPS, driver reports, and any
  terminal-published status with verified rights), never from this file.
- Anything the terminal didn't publish: hours a driver told you, or a process you remember.
  That belongs in a driver note (Phase 10), where it is labelled as a driver's report.
- Anything from a terminal's internal or customer-only system (appointment portals, TOS data).
  Using it needs the terminal's written permission, recorded in `docs/RIGHTS.md` first.

Bump `version` (`YYYY-MM-DD.N`) whenever you change the file. The version is part of
`GET /ports` (`directory_version`) and of the ops view.
