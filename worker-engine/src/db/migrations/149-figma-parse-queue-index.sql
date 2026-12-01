CREATE INDEX IF NOT EXISTS idx_project_files_figma_parse_queue
  ON project_files (mime_type, created_at)
  WHERE upload_status = 'active'
    AND deleted_at IS NULL
    AND metadata->>'figma_parse_status' = 'queued';
