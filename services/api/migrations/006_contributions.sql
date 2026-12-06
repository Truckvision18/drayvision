-- Phase 10: driver-contributed facility intelligence & moderation.

-- 001 created a device-keyed `contributions` table that nothing ever wrote. Contributions are now
-- tied to accounts. Replace it, but refuse if it somehow holds rows (migrate those by hand).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'contributions' AND column_name = 'device_id') THEN
    IF EXISTS (SELECT 1 FROM contributions LIMIT 1) THEN
      RAISE EXCEPTION 'contributions (001 shape) has rows: migrate them by hand before 006';
    END IF;
    DROP TABLE contributions;
  END IF;
END $$;

-- One row per contribution; `doc` is the shared ContributionSchema (validated on every read).
CREATE TABLE IF NOT EXISTS contributions (
  id           text PRIMARY KEY,
  account_id   text NOT NULL,
  facility_id  text NOT NULL,
  kind         text NOT NULL,
  status       text NOT NULL,
  created_at   timestamptz NOT NULL,
  updated_at   timestamptz NOT NULL,
  doc          jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS contributions_account_idx ON contributions (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS contributions_facility_idx ON contributions (facility_id, status);
CREATE INDEX IF NOT EXISTS contributions_status_idx ON contributions (status, created_at);

CREATE TABLE IF NOT EXISTS contribution_validations (
  id          text PRIMARY KEY,
  account_id  text NOT NULL,
  -- c:<contribution id> | e:<facility id>/<entrance id>
  target_key  text NOT NULL,
  verdict     text NOT NULL,
  created_at  timestamptz NOT NULL,
  doc         jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS contribution_validations_target_idx ON contribution_validations (target_key, created_at);
CREATE INDEX IF NOT EXISTS contribution_validations_account_idx ON contribution_validations (account_id, created_at);

-- NEW accounts wait for a moderator; ESTABLISHED ones can confirm entrances; SUSPENDED can't contribute.
CREATE TABLE IF NOT EXISTS contributors (
  account_id  text PRIMARY KEY,
  state       text NOT NULL,
  doc         jsonb NOT NULL
);

-- Facility operator disputes: a flag is not a takedown; a reviewer decides (logged).
CREATE TABLE IF NOT EXISTS operator_flags (
  id           text PRIMARY KEY,
  facility_id  text NOT NULL,
  status       text NOT NULL,
  created_at   timestamptz NOT NULL,
  doc          jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS operator_flags_status_idx ON operator_flags (status, created_at);

-- Every moderation decision, entrance change and original deletion. Append-only.
CREATE TABLE IF NOT EXISTS moderation_log (
  id            text PRIMARY KEY,
  at            timestamptz NOT NULL,
  subject_kind  text NOT NULL,
  subject_id    text NOT NULL,
  facility_id   text,
  doc           jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS moderation_log_subject_idx ON moderation_log (subject_id, at DESC);
CREATE INDEX IF NOT EXISTS moderation_log_facility_idx ON moderation_log (facility_id, at DESC);
CREATE OR REPLACE FUNCTION moderation_log_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'moderation_log is append-only';
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS moderation_log_no_change ON moderation_log;
CREATE TRIGGER moderation_log_no_change BEFORE UPDATE OR DELETE ON moderation_log
  FOR EACH ROW EXECUTE FUNCTION moderation_log_append_only();

-- Driver entrances: last confirmation (12-month decay), open dispute, origin, decay date.
ALTER TABLE truck_entrances ADD COLUMN IF NOT EXISTS last_confirmed_at timestamptz;
ALTER TABLE truck_entrances ADD COLUMN IF NOT EXISTS review jsonb;
ALTER TABLE truck_entrances ADD COLUMN IF NOT EXISTS contribution_id text;
ALTER TABLE truck_entrances ADD COLUMN IF NOT EXISTS decayed_at timestamptz;

INSERT INTO schema_migrations (version) VALUES ('006_contributions') ON CONFLICT DO NOTHING;
