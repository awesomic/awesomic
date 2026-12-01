
ALTER TABLE scheduled_run_executions
  ADD COLUMN IF NOT EXISTS requested_provider TEXT,
  ADD COLUMN IF NOT EXISTS requested_model TEXT,
  ADD COLUMN IF NOT EXISTS effective_provider TEXT,
  ADD COLUMN IF NOT EXISTS effective_model TEXT,
  ADD COLUMN IF NOT EXISTS cost_attribution TEXT;
