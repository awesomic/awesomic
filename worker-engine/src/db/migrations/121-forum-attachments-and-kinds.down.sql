DROP INDEX IF EXISTS idx_forum_attachments_post_created_at;
DROP TABLE IF EXISTS forum_attachments;

UPDATE forum_posts
  SET kind = 'request'
  WHERE kind IN ('showcase', 'question');

ALTER TABLE forum_posts
  DROP CONSTRAINT IF EXISTS forum_posts_kind_check;

ALTER TABLE forum_posts
  ADD CONSTRAINT forum_posts_kind_check
  CHECK (kind IN ('issue', 'request'));
