-- Phase 12: sponsored locations, advertisers and the product metrics pipeline.
--
-- Rules the schema itself keeps:
--  * Advertiser data never meets driver data. sponsored_events has no account, device, session or
--    position column, and its time is rounded down to the hour: an event says "a listing was
--    shown / opened / called in this context, in this hour" — nothing about who.
--  * Driver activity (monthly active drivers, repeat usage) is kept only as a pseudonym per day:
--    driver_key = HMAC(METRICS_PSEUDONYM_KEY, device + month), so it can't be linked across months
--    or back to a device without the key, and it never has a location. Purged after
--    metrics.activityRetentionDays.
--  * Nothing here is read by routing, safety validation, tolls or wait estimates.

CREATE TABLE IF NOT EXISTS advertisers (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  state       text NOT NULL CHECK (state IN ('ACTIVE', 'PAUSED', 'SUSPENDED')),
  created_at  timestamptz NOT NULL
);

-- 001 created sponsored_listings with (id, facility_id, title, geom, active_from, active_to).
-- Phase 12 listings belong to an advertiser and a category. Rows from before Phase 12 have no
-- advertiser (advertiser_id NULL) and are never served: serving joins an ACTIVE advertiser.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'sponsored_listings' AND column_name = 'title') THEN
    ALTER TABLE sponsored_listings RENAME COLUMN title TO business_name;
  END IF;
END $$;

ALTER TABLE sponsored_listings
  ADD COLUMN IF NOT EXISTS advertiser_id text REFERENCES advertisers(id),
  ADD COLUMN IF NOT EXISTS category      text,
  ADD COLUMN IF NOT EXISTS services      text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS address       text,
  ADD COLUMN IF NOT EXISTS phone         text,
  ADD COLUMN IF NOT EXISTS website_url   text,
  ADD COLUMN IF NOT EXISTS description   text,
  -- [{key, value, basis, verified_at, label}] — ADVERTISER_DECLARED until ops verifies one.
  ADD COLUMN IF NOT EXISTS attributes    jsonb NOT NULL DEFAULT '[]',
  -- [{key, value, verified_by, note, at}] — the audit trail behind each VERIFIED attribute (ops only).
  ADD COLUMN IF NOT EXISTS verifications jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS state         text NOT NULL DEFAULT 'PAUSED',
  ADD COLUMN IF NOT EXISTS created_at    timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at    timestamptz NOT NULL DEFAULT now();

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sponsored_listings_state_chk') THEN
    ALTER TABLE sponsored_listings ADD CONSTRAINT sponsored_listings_state_chk CHECK (state IN ('ACTIVE', 'PAUSED', 'ENDED'));
  END IF;
  -- A Phase 12 listing (one with an advertiser) always has its category, services and address.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sponsored_listings_complete_chk') THEN
    ALTER TABLE sponsored_listings ADD CONSTRAINT sponsored_listings_complete_chk
      CHECK (advertiser_id IS NULL OR (category IS NOT NULL AND address IS NOT NULL AND cardinality(services) > 0));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS sponsored_listings_advertiser_idx ON sponsored_listings (advertiser_id);

-- Billable events: IMPRESSION (pin or directory result shown), DETAIL_VIEW, CALL, DIRECTIONS.
-- One phone counts once per listing per sponsored.dedupe window (the markers live only in the
-- cache). Test / internal phones are recorded with billable = false.
CREATE TABLE IF NOT EXISTS sponsored_events (
  id             bigserial PRIMARY KEY,
  listing_id     text NOT NULL REFERENCES sponsored_listings(id),
  advertiser_id  text NOT NULL REFERENCES advertisers(id),
  kind           text NOT NULL CHECK (kind IN ('IMPRESSION', 'DETAIL_VIEW', 'CALL', 'DIRECTIONS')),
  context        text NOT NULL CHECK (context IN ('FUEL_STOP', 'PORT_MOVE', 'FACILITY_VIEW', 'BREAKDOWN', 'SERVICE_SEARCH')),
  at             timestamptz NOT NULL CHECK (mod(extract(epoch FROM at), 3600) = 0),
  billable       boolean NOT NULL
);
CREATE INDEX IF NOT EXISTS sponsored_events_advertiser_idx ON sponsored_events (advertiser_id, at);
CREATE INDEX IF NOT EXISTS sponsored_events_at_idx ON sponsored_events (at);

-- Pseudonymous daily activity: one row per (day, driver_key), no other column.
CREATE TABLE IF NOT EXISTS driver_activity_days (
  day         date NOT NULL,
  driver_key  text NOT NULL,
  PRIMARY KEY (day, driver_key)
);

-- Daily counters (e.g. route_sessions).
CREATE TABLE IF NOT EXISTS metric_counters (
  name   text NOT NULL,
  day    date NOT NULL,
  value  bigint NOT NULL CHECK (value >= 0),
  PRIMARY KEY (name, day)
);

-- When the pipeline started measuring. Nothing before it is claimed.
CREATE TABLE IF NOT EXISTS metrics_pipeline (
  id          integer PRIMARY KEY CHECK (id = 1),
  started_at  timestamptz NOT NULL
);

INSERT INTO schema_migrations (version) VALUES ('008_sponsored') ON CONFLICT DO NOTHING;
