ALTER TABLE project_files
  DROP CONSTRAINT project_files_size_bytes_positive;
ALTER TABLE project_files
  ADD CONSTRAINT project_files_size_bytes_positive CHECK (
    kind IN ('link', 'generated_artifact') OR (size_bytes IS NOT NULL AND size_bytes >= 0)
  );

ALTER TABLE project_workspace_rollout_state
  ADD COLUMN plan_fingerprint TEXT
    CHECK (plan_fingerprint IS NULL OR plan_fingerprint ~ '^[a-f0-9]{64}$'),
  ADD COLUMN manifest_fingerprint TEXT
    CHECK (manifest_fingerprint IS NULL OR manifest_fingerprint ~ '^[a-f0-9]{64}$'),
  ADD COLUMN target_existed BOOLEAN,
  ADD COLUMN planned_entry_count INTEGER NOT NULL DEFAULT 0 CHECK (planned_entry_count >= 0),
  ADD COLUMN planned_total_bytes BIGINT NOT NULL DEFAULT 0 CHECK (planned_total_bytes >= 0),
  ADD COLUMN applied_file_count INTEGER NOT NULL DEFAULT 0 CHECK (applied_file_count >= 0),
  ADD COLUMN retained_copy_status TEXT NOT NULL DEFAULT 'none'
    CHECK (retained_copy_status IN ('none', 'removed', 'retained_enabled_rollback', 'retained_target_drift')),
  ADD COLUMN last_actor_kind TEXT NOT NULL DEFAULT 'system'
    CHECK (last_actor_kind IN ('user', 'system')),
  ADD COLUMN last_actor_user_id UUID,
  ADD CONSTRAINT project_workspace_rollout_state_actor_check CHECK (
    (last_actor_kind = 'user' AND last_actor_user_id IS NOT NULL)
    OR (last_actor_kind = 'system' AND last_actor_user_id IS NULL)
  );

ALTER TABLE project_workspace_rollout_events
  ADD COLUMN actor_kind TEXT NOT NULL DEFAULT 'system'
    CHECK (actor_kind IN ('user', 'system')),
  ADD COLUMN actor_user_id UUID,
  ADD COLUMN planned_entry_count INTEGER NOT NULL DEFAULT 0 CHECK (planned_entry_count >= 0),
  ADD COLUMN planned_total_bytes BIGINT NOT NULL DEFAULT 0 CHECK (planned_total_bytes >= 0),
  ADD COLUMN retained_copy_status TEXT NOT NULL DEFAULT 'none'
    CHECK (retained_copy_status IN ('none', 'removed', 'retained_enabled_rollback', 'retained_target_drift')),
  ADD CONSTRAINT project_workspace_rollout_events_actor_check CHECK (
    (actor_kind = 'user' AND actor_user_id IS NOT NULL)
    OR (actor_kind = 'system' AND actor_user_id IS NULL)
  );

CREATE TABLE project_workspace_rollout_plans (
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  operation_id UUID NOT NULL,
  plan_fingerprint TEXT NOT NULL CHECK (plan_fingerprint ~ '^[a-f0-9]{64}$'),
  manifest_fingerprint TEXT NOT NULL CHECK (manifest_fingerprint ~ '^[a-f0-9]{64}$'),
  source_fingerprint TEXT NOT NULL CHECK (source_fingerprint ~ '^[a-f0-9]{64}$'),
  target_fingerprint TEXT NOT NULL CHECK (target_fingerprint ~ '^[a-f0-9]{64}$'),
  target_existed BOOLEAN NOT NULL,
  entry_count INTEGER NOT NULL CHECK (entry_count >= 0),
  total_bytes BIGINT NOT NULL CHECK (total_bytes >= 0),
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('user', 'system')),
  actor_user_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_id, operation_id),
  CHECK (
    (actor_kind = 'user' AND actor_user_id IS NOT NULL)
    OR (actor_kind = 'system' AND actor_user_id IS NULL)
  )
);

CREATE TABLE project_workspace_rollout_receipts (
  project_id UUID NOT NULL,
  operation_id UUID NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  destination_path_hash TEXT NOT NULL CHECK (destination_path_hash ~ '^[a-f0-9]{64}$'),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('project_folder', 'project_file', 'legacy_task')),
  source_id UUID NOT NULL,
  source_path_hash TEXT NOT NULL CHECK (source_path_hash ~ '^[a-f0-9]{64}$'),
  entry_kind TEXT NOT NULL CHECK (entry_kind IN ('directory', 'file')),
  byte_sha256 TEXT NOT NULL CHECK (byte_sha256 ~ '^[a-f0-9]{64}$'),
  size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
  mode_bits INTEGER NOT NULL CHECK (mode_bits BETWEEN 0 AND 511),
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'published', 'rolling_back', 'rolled_back')),
  published_at TIMESTAMPTZ,
  rollback_started_at TIMESTAMPTZ,
  rolled_back_at TIMESTAMPTZ,
  PRIMARY KEY (project_id, operation_id, ordinal),
  UNIQUE (project_id, operation_id, destination_path_hash),
  FOREIGN KEY (project_id, operation_id)
    REFERENCES project_workspace_rollout_plans(project_id, operation_id) ON DELETE CASCADE
);

CREATE INDEX idx_project_workspace_rollout_receipts_status
  ON project_workspace_rollout_receipts (project_id, operation_id, status, ordinal);

CREATE FUNCTION fence_project_workspace_rollout_mutation() RETURNS trigger AS $$
DECLARE
  scoped_project_id UUID;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.project_id IS DISTINCT FROM NEW.project_id THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'PROJECT_FILE_PROJECT_TRANSFER_FORBIDDEN';
  END IF;
  scoped_project_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.project_id ELSE NEW.project_id END;
  PERFORM id FROM projects WHERE id = scoped_project_id FOR KEY SHARE;
  IF EXISTS (
    SELECT 1
      FROM project_workspace_rollout_state
     WHERE project_id = scoped_project_id
       AND (
         state IN ('quiescing', 'quiesced', 'applying', 'failed')
         OR (state = 'applied' AND origin <> 'native_project')
       )
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER project_files_workspace_rollout_mutation_fence
  BEFORE INSERT OR UPDATE OR DELETE ON project_files
  FOR EACH ROW EXECUTE FUNCTION fence_project_workspace_rollout_mutation();

CREATE TRIGGER project_folders_workspace_rollout_mutation_fence
  BEFORE INSERT OR UPDATE OR DELETE ON project_folders
  FOR EACH ROW EXECUTE FUNCTION fence_project_workspace_rollout_mutation();
