ALTER TABLE project_file_upload_sessions
  ALTER COLUMN uploader_id DROP NOT NULL;

CREATE INDEX IF NOT EXISTS project_file_upload_sessions_uploader_ready_idx
  ON project_file_upload_sessions(uploader_id)
  WHERE state = 'ready' AND uploader_id IS NOT NULL;
