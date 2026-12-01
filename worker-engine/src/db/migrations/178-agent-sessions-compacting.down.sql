
UPDATE agent_sessions
   SET status = 'idle',
       compaction_claim_token = NULL,
       updated_at = NOW()
 WHERE status = 'compacting';

ALTER TABLE agent_sessions DROP CONSTRAINT IF EXISTS agent_sessions_status_check;
ALTER TABLE agent_sessions
  ADD CONSTRAINT agent_sessions_status_check
  CHECK (status IN ('idle', 'queued', 'running', 'awaiting_user', 'interrupted', 'error', 'archived'));

ALTER TABLE agent_sessions
  DROP COLUMN IF EXISTS compaction_claim_token;
