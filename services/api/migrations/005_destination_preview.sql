-- Phase 9: Destination Preview & Know Before You Go.
-- The facility point column (optional since 002) is the STREET-ADDRESS point. Navigation uses it
-- only when the facility has no verified truck entrance, and then says so plainly.
COMMENT ON COLUMN facilities.geom IS 'Street-address point. Navigation target ONLY when no verified truck entrance exists (Phase 9).';
-- Where trucks may wait or park ("parking notes" in the preview), same shape as staging_area.
ALTER TABLE facilities ADD COLUMN IF NOT EXISTS parking jsonb;

INSERT INTO schema_migrations (version) VALUES ('005_destination_preview') ON CONFLICT DO NOTHING;
