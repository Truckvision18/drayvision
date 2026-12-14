-- Phase 11: NY/NJ port intelligence.
--
-- Two kinds of data, kept apart on purpose:
--  * ANONYMOUS aggregates — wait_time_observations (001) and wait_corrections: facility, rounded
--    time, minutes / kind, source. No account, device, session or position column, so nothing
--    in them can name a driver.
--  * RAW individual data — port_tracking_sessions + port_trace_points (opt-in GPS for one trip)
--    and port_gate_events ("arrived at gate", until "cleared" pairs it). Kept only to compute the
--    aggregates and purged by the worker after ports.tracking.rawRetentionDays (default 30).
--    No API route returns a trace.

-- Observation sources (Phase 11): opt-in GPS trips, arrived→cleared gate times, wait reports,
-- terminal-published status.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'wait_time_observations_source_chk') THEN
    ALTER TABLE wait_time_observations ADD CONSTRAINT wait_time_observations_source_chk
      CHECK (source IN ('GEOFENCE_DWELL', 'DRIVER_GATE_TIMES', 'DRIVER_REPORT', 'TERMINAL_FEED'));
  END IF;
END $$;

-- "Gate is moving fast" / "gate is stopped", from drivers on site. Anonymous like observations.
CREATE TABLE IF NOT EXISTS wait_corrections (
  id           bigserial PRIMARY KEY,
  facility_id  text NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
  at           timestamptz NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('MOVING_FAST', 'STOPPED'))
);
CREATE INDEX IF NOT EXISTS wait_corrections_facility_time_idx ON wait_corrections (facility_id, at DESC);

-- One driver's opt-in session (per trip, explicit start / stop, stops on its own at expires_at).
CREATE TABLE IF NOT EXISTS port_tracking_sessions (
  id             text PRIMARY KEY,
  account_id     text NOT NULL,
  terminal_id    text NOT NULL,
  move_id        text,
  state          text NOT NULL CHECK (state IN ('ACTIVE', 'STOPPED', 'EXPIRED')),
  started_at     timestamptz NOT NULL,
  expires_at     timestamptz NOT NULL,
  ended_at       timestamptz,
  -- The zone the app may send points from: a circle around the move's gate (a public place).
  zone_lng       double precision NOT NULL,
  zone_lat       double precision NOT NULL,
  zone_radius_m  double precision NOT NULL CHECK (zone_radius_m > 0),
  contributed    boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX IF NOT EXISTS port_tracking_one_active_idx ON port_tracking_sessions (account_id) WHERE state = 'ACTIVE';
CREATE INDEX IF NOT EXISTS port_tracking_account_idx ON port_tracking_sessions (account_id, started_at);
CREATE INDEX IF NOT EXISTS port_tracking_purge_idx ON port_tracking_sessions (started_at) WHERE state <> 'ACTIVE';

CREATE TABLE IF NOT EXISTS port_trace_points (
  session_id  text NOT NULL REFERENCES port_tracking_sessions(id) ON DELETE CASCADE,
  t           timestamptz NOT NULL,
  lng         double precision NOT NULL,
  lat         double precision NOT NULL,
  accuracy_m  double precision
);
CREATE INDEX IF NOT EXISTS port_trace_points_session_idx ON port_trace_points (session_id, t);

-- Only arrivals are stored; "cleared" pairs with one, makes an anonymous observation, and deletes it.
CREATE TABLE IF NOT EXISTS port_gate_events (
  id           bigserial PRIMARY KEY,
  account_id   text NOT NULL,
  facility_id  text NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('ARRIVED_AT_GATE')),
  at           timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS port_gate_events_account_idx ON port_gate_events (account_id, facility_id, at);
CREATE INDEX IF NOT EXISTS port_gate_events_purge_idx ON port_gate_events (at);

INSERT INTO schema_migrations (version) VALUES ('007_ports') ON CONFLICT DO NOTHING;
