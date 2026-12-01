ALTER TABLE project_drive_state
  DROP COLUMN IF EXISTS left_drive_at,
  DROP COLUMN IF EXISTS files_mirror_incomplete,
  DROP COLUMN IF EXISTS files_refresh_pending;
