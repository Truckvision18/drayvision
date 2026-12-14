# Facilities (Phase 9/10)

Seed records for port terminals, rail ramps, warehouses and their **truck entrances** (which are
often not the street address). Format: `{ "records": Facility[] }` (`FacilitySchema` in
`packages/shared`). Navigation to a facility targets its **verified** truck entrance (Phase 9,
`navigationTarget()`). With no verified entrance it goes to `address_location` (the geocoded
street-address point, recorded with its source) and tells the driver "Truck entrance not yet
verified — navigating to address". With neither, the facility cannot be routed to at all.
- `address_location` is optional; never copy it into an entrance, and never mark an entrance
  verified without who + when.

- Each truck entrance has its own `coords`, `street`, `is_primary` (exactly one per facility) and
  `source`: `OFFICIAL`, `DRIVER_VERIFIED` or `UNVERIFIED`. Verified entrances must record
  `verified_by` and `verified_at`.
- When `DATABASE_URL` is set the API reads facilities from Postgres; otherwise it serves these
  seed files from memory.
- The scaffold ships empty on purpose — no unverified locations.
