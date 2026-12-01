CREATE INDEX IF NOT EXISTS skill_usage_events_session_created_idx
  ON skill_usage_events (session_id, created_at, skill_id);
