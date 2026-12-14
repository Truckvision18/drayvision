-- 004: Phase 5 — safety validation log (replayable) and driver hazard reports (review queue).

-- Every validation, pass or reject, with the exact inputs and dataset version that judged it.
CREATE TABLE IF NOT EXISTS safety_validations (
  validation_id        text PRIMARY KEY,
  route_id             text,
  candidate_index      integer,
  account_id           text NOT NULL,
  reason               text NOT NULL,
  status               text NOT NULL CHECK (status IN ('PASS', 'PASS_WITH_WARNINGS', 'REJECT')),
  restrictions_version text NOT NULL,
  validated_at         timestamptz NOT NULL,
  entry                jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS safety_validations_route_idx ON safety_validations (route_id);
CREATE INDEX IF NOT EXISTS safety_validations_day_status_idx ON safety_validations (validated_at, status);

-- Driver hazard reports: input, not truth. Only reviewed + released records reach validation.
CREATE TABLE IF NOT EXISTS hazard_reports (
  id         text PRIMARY KEY,
  account_id text NOT NULL,
  status     text NOT NULL CHECK (status IN ('SUBMITTED', 'ACCEPTED', 'REJECTED', 'SHIPPED')),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  report     jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS hazard_reports_account_idx ON hazard_reports (account_id, created_at);
CREATE INDEX IF NOT EXISTS hazard_reports_status_idx ON hazard_reports (status, created_at);

INSERT INTO schema_migrations (version) VALUES ('004_safety') ON CONFLICT DO NOTHING;
