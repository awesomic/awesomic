ALTER TABLE marketplace_human_briefs
  ADD COLUMN IF NOT EXISTS send_error_code TEXT NULL,
  ADD COLUMN IF NOT EXISTS send_error_message TEXT NULL,
  ADD COLUMN IF NOT EXISTS send_notice TEXT NULL;
