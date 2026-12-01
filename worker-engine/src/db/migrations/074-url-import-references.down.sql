
DROP INDEX IF EXISTS idx_project_files_source_domain;
DROP TABLE IF EXISTS project_url_imports;

ALTER TABLE project_files
  DROP CONSTRAINT IF EXISTS project_files_size_bytes_positive;
ALTER TABLE project_files
  ADD CONSTRAINT project_files_size_bytes_positive CHECK (
    kind IN ('link', 'generated_artifact') OR (size_bytes IS NOT NULL AND size_bytes > 0)
  );

ALTER TABLE project_files
  DROP CONSTRAINT IF EXISTS project_files_address_for_kind;
ALTER TABLE project_files
  ADD CONSTRAINT project_files_address_for_kind CHECK (
    (kind IN ('file','video','design_md','generated_artifact') AND storage_path IS NOT NULL AND external_url IS NULL) OR
    (kind = 'link' AND external_url IS NOT NULL AND storage_path IS NULL)
  );

ALTER TABLE project_files
  DROP CONSTRAINT IF EXISTS project_files_kind_check;
ALTER TABLE project_files
  ADD CONSTRAINT project_files_kind_check
  CHECK (kind IN ('file', 'link', 'video', 'design_md', 'generated_artifact'));
