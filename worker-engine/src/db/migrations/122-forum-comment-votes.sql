
CREATE TABLE IF NOT EXISTS forum_comment_votes (
  comment_id  UUID NOT NULL REFERENCES forum_comments(id) ON DELETE CASCADE,
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (comment_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_forum_comment_votes_user
  ON forum_comment_votes(user_id);
