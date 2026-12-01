
ALTER TABLE forum_attachments
  ADD COLUMN IF NOT EXISTS comment_id UUID REFERENCES forum_comments(id) ON DELETE CASCADE;

ALTER TABLE forum_attachments
  ALTER COLUMN post_id DROP NOT NULL;

ALTER TABLE forum_attachments
  DROP CONSTRAINT IF EXISTS forum_attachments_one_parent;

ALTER TABLE forum_attachments
  ADD CONSTRAINT forum_attachments_one_parent
  CHECK ((post_id IS NOT NULL) <> (comment_id IS NOT NULL));

CREATE INDEX IF NOT EXISTS idx_forum_attachments_comment_created_at
  ON forum_attachments(comment_id, created_at ASC);
