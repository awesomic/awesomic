
ALTER TABLE project_files
  DROP CONSTRAINT project_files_kind_check;

ALTER TABLE project_files
  ADD CONSTRAINT project_files_kind_check
  CHECK (kind IN ('file', 'link', 'video', 'design_md', 'generated_artifact', 'reference'));

ALTER TABLE project_files
  DROP CONSTRAINT project_files_address_for_kind;

ALTER TABLE project_files
  ADD CONSTRAINT project_files_address_for_kind CHECK (
    (kind IN ('file','video','design_md','generated_artifact','reference')
       AND storage_path IS NOT NULL AND external_url IS NULL) OR
    (kind = 'link' AND external_url IS NOT NULL AND storage_path IS NULL)
  );

ALTER TABLE project_files
  DROP CONSTRAINT project_files_size_bytes_positive;

ALTER TABLE project_files
  ADD CONSTRAINT project_files_size_bytes_positive CHECK (
    kind IN ('link', 'generated_artifact') OR (size_bytes IS NOT NULL AND size_bytes > 0)
  );

CREATE TABLE project_url_imports (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id         UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_url         TEXT NOT NULL CHECK (source_url <> ''),
  source_domain      TEXT NOT NULL CHECK (source_domain <> ''),
  design_md_file_id  UUID REFERENCES project_files(id) ON DELETE SET NULL,
  status             TEXT NOT NULL DEFAULT 'queued'
                     CHECK (status IN ('queued','running','done','failed')),
  error              TEXT,
  asset_count        INTEGER NOT NULL DEFAULT 0 CHECK (asset_count >= 0),
  crawl_job_id       UUID,
  created_by         UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at       TIMESTAMPTZ
);

CREATE INDEX idx_project_url_imports_project_status
  ON project_url_imports(project_id, status);

CREATE UNIQUE INDEX idx_project_url_imports_active
  ON project_url_imports(project_id, source_domain)
  WHERE status IN ('queued','running');

CREATE TRIGGER trg_project_url_imports_updated_at BEFORE UPDATE ON project_url_imports
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE INDEX idx_project_files_source_domain
  ON project_files((metadata->>'source_domain'))
  WHERE deleted_at IS NULL AND metadata ? 'source_domain';
