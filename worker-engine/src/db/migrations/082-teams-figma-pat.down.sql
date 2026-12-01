
DROP INDEX IF EXISTS idx_project_files_figma_file_key;

ALTER TABLE teams
  DROP COLUMN IF EXISTS figma_pat_set_at,
  DROP COLUMN IF EXISTS figma_pat_last4,
  DROP COLUMN IF EXISTS figma_pat_encrypted;
