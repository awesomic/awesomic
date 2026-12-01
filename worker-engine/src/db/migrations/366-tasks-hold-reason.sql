ALTER TABLE tasks ADD COLUMN IF NOT EXISTS hold_reason TEXT NULL;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS chk_tasks_hold_reason;
ALTER TABLE tasks ADD CONSTRAINT chk_tasks_hold_reason CHECK (
  hold_reason IS NULL OR (hold_reason IN ('billing') AND status = 'on_hold')
) NOT VALID;
