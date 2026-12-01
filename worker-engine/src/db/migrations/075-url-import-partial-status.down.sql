
UPDATE project_url_imports SET status = 'failed' WHERE status = 'partial';

ALTER TABLE project_url_imports
  DROP CONSTRAINT IF EXISTS project_url_imports_status_check;

ALTER TABLE project_url_imports
  ADD CONSTRAINT project_url_imports_status_check
  CHECK (status IN ('queued','running','done','failed'));
