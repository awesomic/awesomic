ALTER TABLE project_workspace_rollout_state
  ADD COLUMN origin TEXT NOT NULL DEFAULT 'migrated_project'
    CHECK (origin IN ('migrated_project', 'native_project'));
