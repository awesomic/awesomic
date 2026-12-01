DROP INDEX IF EXISTS user_agent_trials_day6_email_due_idx;
ALTER TABLE user_agent_trials DROP COLUMN IF EXISTS day6_email_sent_at;
