
UPDATE agent_sessions SET status = 'idle' WHERE status = 'queued';

ALTER TABLE agent_sessions DROP CONSTRAINT IF EXISTS agent_sessions_status_check;
ALTER TABLE agent_sessions
  ADD CONSTRAINT agent_sessions_status_check
  CHECK (status IN ('idle', 'running', 'awaiting_user', 'interrupted', 'error', 'archived'));

DROP INDEX IF EXISTS agent_sessions_status_idx;
CREATE INDEX IF NOT EXISTS agent_sessions_status_idx
  ON agent_sessions (status)
  WHERE status IN ('running', 'awaiting_user', 'interrupted', 'error');
