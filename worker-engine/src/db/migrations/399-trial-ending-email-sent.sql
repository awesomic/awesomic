
ALTER TABLE user_agent_trials ADD COLUMN IF NOT EXISTS day6_email_sent_at TIMESTAMPTZ NULL;

CREATE INDEX IF NOT EXISTS user_agent_trials_day6_email_due_idx
  ON user_agent_trials (ends_at)
  WHERE ended_at IS NULL AND day6_email_sent_at IS NULL;
