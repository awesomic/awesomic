
ALTER TABLE agent_sessions
  ADD COLUMN IF NOT EXISTS compaction_claim_token UUID;

ALTER TABLE agent_sessions DROP CONSTRAINT IF EXISTS agent_sessions_status_check;
ALTER TABLE agent_sessions
  ADD CONSTRAINT agent_sessions_status_check
  CHECK (status IN ('idle', 'queued', 'running', 'awaiting_user', 'compacting', 'interrupted', 'error', 'archived'));
