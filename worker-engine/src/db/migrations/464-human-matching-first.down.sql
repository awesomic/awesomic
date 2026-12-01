DROP INDEX IF EXISTS marketplace_human_briefs_undelivered_idx;
DROP INDEX IF EXISTS marketplace_human_briefs_unsent_idx;
ALTER TABLE marketplace_human_briefs
  DROP CONSTRAINT IF EXISTS marketplace_human_briefs_delivered_check,
  DROP CONSTRAINT IF EXISTS marketplace_human_briefs_matching_reason_code_check,
  DROP CONSTRAINT IF EXISTS marketplace_human_briefs_send_attempts_check,
  DROP COLUMN IF EXISTS type_mismatch_at,
  DROP COLUMN IF EXISTS suggested_task_type_id,
  DROP COLUMN IF EXISTS delivered_at,
  DROP COLUMN IF EXISTS delivered_revision,
  DROP COLUMN IF EXISTS ready_revision,
  DROP COLUMN IF EXISTS matching_reason_code,
  DROP COLUMN IF EXISTS send_attempts,
  DROP COLUMN IF EXISTS initial_send,
  DROP COLUMN IF EXISTS matching_first;
