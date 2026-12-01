ALTER TABLE project_drive_state
  ADD COLUMN IF NOT EXISTS drive_size_bytes BIGINT NULL,
  ADD COLUMN IF NOT EXISTS drive_ignored_usage JSONB NULL,
  ADD COLUMN IF NOT EXISTS drive_ignored_measured_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS drive_ignored_claimed_at TIMESTAMPTZ NULL;
