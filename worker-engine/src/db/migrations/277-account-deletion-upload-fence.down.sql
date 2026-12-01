DROP INDEX IF EXISTS project_file_upload_sessions_uploader_ready_idx;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM project_file_upload_sessions WHERE uploader_id IS NULL) THEN
    RAISE EXCEPTION 'Cannot roll back migration 277 after an uploader account has been detached';
  END IF;
END $$;

ALTER TABLE project_file_upload_sessions
  ALTER COLUMN uploader_id SET NOT NULL;
