
ALTER TABLE task_brief_plans
  ADD COLUMN IF NOT EXISTS submission_context JSONB NULL;
