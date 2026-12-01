DROP INDEX IF EXISTS agent_task_comments_author_idx;
DROP INDEX IF EXISTS agent_task_comments_parent_idx;

ALTER TABLE agent_task_comments
  DROP COLUMN IF EXISTS deleted_at,
  DROP COLUMN IF EXISTS parent_comment_id,
  DROP COLUMN IF EXISTS author_id;
