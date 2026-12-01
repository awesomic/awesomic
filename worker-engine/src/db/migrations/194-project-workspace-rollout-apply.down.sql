DROP TRIGGER IF EXISTS project_files_workspace_rollout_mutation_fence ON project_files;
DROP TRIGGER IF EXISTS project_folders_workspace_rollout_mutation_fence ON project_folders;
DROP FUNCTION IF EXISTS fence_project_workspace_rollout_mutation();

DROP TABLE IF EXISTS project_workspace_rollout_receipts;
DROP TABLE IF EXISTS project_workspace_rollout_plans;

ALTER TABLE project_workspace_rollout_events
  DROP CONSTRAINT IF EXISTS project_workspace_rollout_events_actor_check,
  DROP COLUMN IF EXISTS planned_total_bytes,
  DROP COLUMN IF EXISTS planned_entry_count,
  DROP COLUMN IF EXISTS retained_copy_status,
  DROP COLUMN IF EXISTS actor_user_id,
  DROP COLUMN IF EXISTS actor_kind;

ALTER TABLE project_workspace_rollout_state
  DROP CONSTRAINT IF EXISTS project_workspace_rollout_state_actor_check,
  DROP COLUMN IF EXISTS last_actor_user_id,
  DROP COLUMN IF EXISTS last_actor_kind,
  DROP COLUMN IF EXISTS retained_copy_status,
  DROP COLUMN IF EXISTS applied_file_count,
  DROP COLUMN IF EXISTS planned_total_bytes,
  DROP COLUMN IF EXISTS planned_entry_count,
  DROP COLUMN IF EXISTS manifest_fingerprint,
  DROP COLUMN IF EXISTS target_existed,
  DROP COLUMN IF EXISTS plan_fingerprint;

ALTER TABLE project_files
  DROP CONSTRAINT project_files_size_bytes_positive;
ALTER TABLE project_files
  ADD CONSTRAINT project_files_size_bytes_positive CHECK (
    kind IN ('link', 'generated_artifact') OR (size_bytes IS NOT NULL AND size_bytes > 0)
  ) NOT VALID;
