
CREATE TABLE IF NOT EXISTS forum_posts (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title       TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 160),
  body        TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 5000),
  kind        TEXT NOT NULL DEFAULT 'request' CHECK (kind IN ('issue', 'request')),
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'planned', 'done')),
  created_by  UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS forum_comments (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id     UUID NOT NULL REFERENCES forum_posts(id) ON DELETE CASCADE,
  body        TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 3000),
  created_by  UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS forum_post_votes (
  post_id     UUID NOT NULL REFERENCES forum_posts(id) ON DELETE CASCADE,
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (post_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_forum_posts_created_at
  ON forum_posts(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_forum_comments_post_created_at
  ON forum_comments(post_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_forum_votes_user
  ON forum_post_votes(user_id);
