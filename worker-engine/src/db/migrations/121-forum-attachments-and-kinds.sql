
ALTER TABLE forum_posts
  DROP CONSTRAINT IF EXISTS forum_posts_kind_check;

ALTER TABLE forum_posts
  ADD CONSTRAINT forum_posts_kind_check
  CHECK (kind IN ('issue', 'request', 'showcase', 'question'));

CREATE TABLE IF NOT EXISTS forum_attachments (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id      UUID NOT NULL REFERENCES forum_posts(id) ON DELETE CASCADE,
  uploaded_by  UUID REFERENCES users(id) ON DELETE SET NULL,
  file_name    TEXT NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 240),
  mime_type    TEXT NOT NULL CHECK (char_length(mime_type) BETWEEN 1 AND 120),
  size_bytes   INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 10000000),
  storage_key  TEXT NOT NULL UNIQUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_forum_attachments_post_created_at
  ON forum_attachments(post_id, created_at ASC);
