CREATE TABLE IF NOT EXISTS chat_notification_prefs (
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_id    UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,   -- group_chat, dm, agent (threads follow the parent)
  level      TEXT NOT NULL CONSTRAINT chat_notification_prefs_level_check CHECK (level IN ('all','mentions','off')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, chat_id)
);
CREATE INDEX IF NOT EXISTS idx_chat_notification_prefs_chat ON chat_notification_prefs (chat_id) WHERE level <> 'all';

ALTER TABLE users ADD COLUMN IF NOT EXISTS chat_push_default TEXT NOT NULL DEFAULT 'all';   -- metadata-only on PG16
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_chat_push_default_check;
ALTER TABLE users ADD CONSTRAINT users_chat_push_default_check CHECK (chat_push_default IN ('all','mentions','off')) NOT VALID;

