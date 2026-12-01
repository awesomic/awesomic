
CREATE TABLE project_workspace_rollout_plan_entries (
  project_id UUID NOT NULL,
  operation_id UUID NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  entry_kind TEXT NOT NULL CHECK (entry_kind IN ('directory', 'file')),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('project_folder', 'project_file', 'legacy_task')),
  source_id UUID NOT NULL,
  source_relative_path TEXT NOT NULL,
  destination_relative_path TEXT NOT NULL,
  byte_sha256 TEXT NOT NULL CHECK (byte_sha256 ~ '^[a-f0-9]{64}$'),
  size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
  mode_bits INTEGER NOT NULL CHECK (mode_bits BETWEEN 0 AND 511),
  PRIMARY KEY (project_id, operation_id, ordinal),
  FOREIGN KEY (project_id, operation_id)
    REFERENCES project_workspace_rollout_plans(project_id, operation_id) ON DELETE CASCADE
);

ALTER TABLE project_workspace_rollout_state
  ADD COLUMN last_rollback_source TEXT NOT NULL DEFAULT 'not_applicable'
    CHECK (last_rollback_source IN ('not_applicable', 'live_plan', 'durable_manifest'));

ALTER TABLE project_workspace_rollout_events
  ADD COLUMN rollback_source TEXT NOT NULL DEFAULT 'not_applicable'
    CHECK (rollback_source IN ('not_applicable', 'live_plan', 'durable_manifest'));
