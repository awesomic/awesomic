
ALTER TABLE teams
  ADD COLUMN IF NOT EXISTS figma_pat_encrypted text,
  ADD COLUMN IF NOT EXISTS figma_pat_last4     text,
  ADD COLUMN IF NOT EXISTS figma_pat_set_at    timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS idx_project_files_figma_file_key
  ON project_files (project_id, (metadata->>'file_key'))
  WHERE kind = 'link'
    AND deleted_at IS NULL
    AND metadata->>'source' = 'figma';
