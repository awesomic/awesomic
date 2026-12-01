DROP INDEX IF EXISTS idx_forum_attachments_comment_created_at;

DELETE FROM forum_attachments WHERE comment_id IS NOT NULL;

ALTER TABLE forum_attachments
  DROP CONSTRAINT IF EXISTS forum_attachments_one_parent;

ALTER TABLE forum_attachments
  DROP COLUMN IF EXISTS comment_id;

ALTER TABLE forum_attachments
  ALTER COLUMN post_id SET NOT NULL;
