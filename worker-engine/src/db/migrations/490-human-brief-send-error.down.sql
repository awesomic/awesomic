ALTER TABLE marketplace_human_briefs
  DROP COLUMN IF EXISTS send_error_code,
  DROP COLUMN IF EXISTS send_error_message,
  DROP COLUMN IF EXISTS send_notice;
