
CREATE TABLE project_file_usage (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id          UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  file_id         UUID NOT NULL REFERENCES project_files(id) ON DELETE CASCADE,
  file_version_id UUID REFERENCES project_file_versions(id) ON DELETE SET NULL,
  phase           TEXT NOT NULL,
  role            TEXT NOT NULL,
  usage_type      TEXT NOT NULL CHECK (usage_type IN (
    'reused_asset','reference_only','content_source','brand_rule','edited'
  )),
  recorded_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX project_file_usage_run_idx  ON project_file_usage(run_id);
CREATE INDEX project_file_usage_file_idx ON project_file_usage(file_id);
