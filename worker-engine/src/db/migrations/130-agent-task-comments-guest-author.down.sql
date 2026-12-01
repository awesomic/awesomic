DROP INDEX IF EXISTS agent_task_comments_guest_idx;

ALTER TABLE agent_task_comments
  DROP COLUMN IF EXISTS guest_id;
