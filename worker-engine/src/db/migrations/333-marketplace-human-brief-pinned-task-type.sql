ALTER TABLE marketplace_human_briefs
  ADD COLUMN IF NOT EXISTS pinned_task_type_id BIGINT
    CONSTRAINT marketplace_human_briefs_pinned_task_type_id_check CHECK (pinned_task_type_id > 0);
