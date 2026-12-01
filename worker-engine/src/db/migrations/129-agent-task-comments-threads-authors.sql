
ALTER TABLE agent_task_comments
  ADD COLUMN IF NOT EXISTS author_id         UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS parent_comment_id UUID REFERENCES agent_task_comments(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS deleted_at        TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS agent_task_comments_parent_idx
  ON agent_task_comments(parent_comment_id)
  WHERE parent_comment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS agent_task_comments_author_idx
  ON agent_task_comments(author_id)
  WHERE author_id IS NOT NULL;

UPDATE agent_task_comments c
   SET author_id = u.id
  FROM users u
 WHERE c.author_id IS NULL
   AND c.author IS NOT NULL
   AND lower(u.email) = lower(c.author);

UPDATE agent_task_comments c
   SET author_id = u.id
  FROM users u
 WHERE c.author_id IS NULL
   AND c.author IS NOT NULL
   AND u.name = c.author
   AND (SELECT count(*) FROM users u2 WHERE u2.name = u.name) = 1;
