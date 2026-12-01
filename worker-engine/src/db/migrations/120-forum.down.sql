DROP INDEX IF EXISTS idx_forum_votes_user;
DROP INDEX IF EXISTS idx_forum_comments_post_created_at;
DROP INDEX IF EXISTS idx_forum_posts_created_at;

DROP TABLE IF EXISTS forum_post_votes;
DROP TABLE IF EXISTS forum_comments;
DROP TABLE IF EXISTS forum_posts;
