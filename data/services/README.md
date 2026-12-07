# Stops & services directory: organic places (Phase 12)

`places.json` holds the **organic** (unpaid) places the stops & services directory shows: truck
fuel, truck parking, truck repair, truck tires and container yards near the driver. The API loads
it at startup (`sponsored.directory.placeFiles`) and refuses to start if a file is missing or
invalid, has a duplicate id, or names a rights entry that doesn't exist. The schema is
`ServiceDirectoryFileSchema` in `packages/shared/src/sponsored.ts`.

Sponsored listings are **not** in this file. Advertisers' listings live in the database
(`sponsored_listings`, created through the ops routes) and are always labelled "Sponsored".

`places.json` **ships empty on purpose.** We don't type places in from memory, a forum or another
app. Every record names where it came from and the rights entry that decides whether it may be
shown.

## Where records come from

1. **OpenStreetMap**, through the importer:

   ```bash
   npx tsx scripts/service-places.ts --osm <export.geojson|.geojsonseq> --osm-date YYYY-MM-DD
   ```

   The input is an `osmium export` or Overpass GeoJSON export of the pilot area. Only places
   tagged as truck-relevant are kept (`services/api/src/sponsored/osmPlaces.ts`); an ordinary gas
   station or car repair shop is never guessed to take a 53' rig:

   | Kind | OSM tags |
   |---|---|
   | Fuel | `amenity=fuel` with `hgv=yes|designated`, or `fuel:HGV_diesel=yes` |
   | Parking | `amenity=parking` with `hgv=yes|designated` (`designated` = a legal place to stop); `highway=rest_area|services` unless `hgv=no` |
   | Repair | `shop=truck_repair` |
   | Tires | `shop=tyres` with `hgv=yes|designated` |
   | Yards | no reliable OSM tag: only verified entries |

   Attributes come straight from tags (`fuel:diesel`, `fuel:adblue`, `opening_hours=24/7`,
   `capacity:hgv`) and are shown as "From OpenStreetMap". Same input and date ⇒ byte-identical
   file.

2. **Verified entries** added by a person who checked the place's own published information
   (with `provenance.source_url`, the date, and a rights entry that covers it).

## Before the pilot serves any of it

- The `osm` rights entry must be `verified` (pilot / prod serve no unverified source, so the
  directory returns no organic places there until then).
- Counsel must answer the ODbL question recorded in `docs/RIGHTS.md`: whether serving this
  derived place file counts as "publicly using" a derived database (share-alike).
- Every result is shown with its source's attribution ("© OpenStreetMap contributors").

## Safety-relevant places

`safety_relevant: true` marks somewhere a driver can legally stop (designated truck parking, a
public rest area). The directory never ranks a sponsored result above a safety-relevant one.

## A record

```json
{
  "id": "osm-node-123",
  "name": "As tagged, or e.g. \"Truck parking (unnamed in OpenStreetMap)\"",
  "kinds": ["PARKING"],
  "location": { "lng": -74.15, "lat": 40.68 },
  "address": "100 Doremus Ave, Newark or null",
  "attributes": [{ "key": "TRUCK_PARKING_SPACES", "value": 60 }],
  "safety_relevant": true,
  "provenance": {
    "source": "OpenStreetMap",
    "source_url": "https://www.openstreetmap.org/node/123",
    "rights_id": "osm",
    "retrieved_at": "2026-12-01T00:00:00.000Z",
    "source_record_id": "node/123"
  }
}
```

Tests use their own fixture (`services/api/test/fixtures/services/places.json`), never this file.
