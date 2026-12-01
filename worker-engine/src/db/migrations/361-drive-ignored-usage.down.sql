ALTER TABLE project_drive_state
  DROP COLUMN IF EXISTS drive_ignored_claimed_at,
  DROP COLUMN IF EXISTS drive_ignored_measured_at,
  DROP COLUMN IF EXISTS drive_ignored_usage,
  DROP COLUMN IF EXISTS drive_size_bytes;
