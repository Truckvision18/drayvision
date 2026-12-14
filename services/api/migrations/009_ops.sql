-- Phase 13: cost controls, monitoring and operations.

-- The shared meter: metered provider usage per UTC day. Every API / worker process adds its
-- buffered counts here and reads the month back, so budgets are enforced on what the whole
-- deployment spent (not one process's share) and the actuals survive restarts.
--   calls       billable units (tile requests are weighted; everything else 1 per call)
--   requests    upstream attempts (successes + errors)
--   errors      failed upstream attempts (for provider error rates)
--   cache_hits  answered from our cache (no upstream call)
CREATE TABLE IF NOT EXISTS meter_daily (
  day         date NOT NULL,
  provider    text NOT NULL,
  calls       double precision NOT NULL DEFAULT 0 CHECK (calls >= 0),
  requests    bigint NOT NULL DEFAULT 0 CHECK (requests >= 0),
  errors      bigint NOT NULL DEFAULT 0 CHECK (errors >= 0),
  cache_hits  bigint NOT NULL DEFAULT 0 CHECK (cache_hits >= 0),
  PRIMARY KEY (day, provider)
);

-- Replaced by meter_daily before anything wrote to it.
DROP TABLE IF EXISTS metered_calls;

-- Every alert raised, and the de-duplication key that stops the same alert repeating.
CREATE TABLE IF NOT EXISTS ops_alerts (
  id          text PRIMARY KEY,
  kind        text NOT NULL,
  severity    text NOT NULL CHECK (severity IN ('CRITICAL', 'HIGH', 'WARNING', 'INFO')),
  dedupe_key  text NOT NULL,
  summary     text NOT NULL,
  details     jsonb NOT NULL DEFAULT '{}'::jsonb,
  raised_at   timestamptz NOT NULL,
  delivered   boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS ops_alerts_key_idx ON ops_alerts (dedupe_key, raised_at DESC);
CREATE INDEX IF NOT EXISTS ops_alerts_time_idx ON ops_alerts (raised_at DESC);

-- Generated reports: the daily ops summary and the weekly one-page cost report. One per period.
CREATE TABLE IF NOT EXISTS ops_reports (
  kind          text NOT NULL CHECK (kind IN ('DAILY_OPS', 'WEEKLY_COST')),
  period_start  date NOT NULL,
  period_end    date NOT NULL,
  generated_at  timestamptz NOT NULL,
  body          jsonb NOT NULL,
  text          text NOT NULL,
  PRIMARY KEY (kind, period_start)
);

-- What each retention / maintenance run deleted (the logged deletion report).
CREATE TABLE IF NOT EXISTS retention_log (
  id       bigserial PRIMARY KEY,
  job      text NOT NULL,
  ran_at   timestamptz NOT NULL,
  ok       boolean NOT NULL,
  report   jsonb NOT NULL,
  error    text
);
CREATE INDEX IF NOT EXISTS retention_log_job_idx ON retention_log (job, ran_at DESC);

-- Database backups and restore drills.
CREATE TABLE IF NOT EXISTS backup_runs (
  id           bigserial PRIMARY KEY,
  kind         text NOT NULL CHECK (kind IN ('BACKUP', 'RESTORE_DRILL')),
  started_at   timestamptz NOT NULL,
  finished_at  timestamptz NOT NULL,
  ok           boolean NOT NULL,
  file         text,
  bytes        bigint,
  sha256       text,
  details      jsonb NOT NULL DEFAULT '{}'::jsonb,
  error        text
);
CREATE INDEX IF NOT EXISTS backup_runs_time_idx ON backup_runs (started_at DESC);

INSERT INTO schema_migrations (version) VALUES ('009_ops') ON CONFLICT DO NOTHING;
