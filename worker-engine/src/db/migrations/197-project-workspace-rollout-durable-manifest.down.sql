ALTER TABLE project_workspace_rollout_events DROP COLUMN IF EXISTS rollback_source;
ALTER TABLE project_workspace_rollout_state DROP COLUMN IF EXISTS last_rollback_source;
DROP TABLE IF EXISTS project_workspace_rollout_plan_entries;
