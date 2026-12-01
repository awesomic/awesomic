
ALTER TABLE agent_task_comments
  ADD COLUMN IF NOT EXISTS guest_id TEXT;

CREATE INDEX IF NOT EXISTS agent_task_comments_guest_idx
  ON agent_task_comments(guest_id)
  WHERE guest_id IS NOT NULL;
