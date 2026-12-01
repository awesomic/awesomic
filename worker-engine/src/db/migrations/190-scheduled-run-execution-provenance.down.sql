ALTER TABLE scheduled_run_executions
  DROP COLUMN IF EXISTS cost_attribution,
  DROP COLUMN IF EXISTS effective_model,
  DROP COLUMN IF EXISTS effective_provider,
  DROP COLUMN IF EXISTS requested_model,
  DROP COLUMN IF EXISTS requested_provider;
