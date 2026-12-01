CREATE TABLE IF NOT EXISTS user_app_sessions (
  agent_session_id    UUID NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  composio_session_id TEXT NOT NULL UNIQUE CHECK (char_length(composio_session_id) BETWEEN 1 AND 200),
  toolkits_hash       TEXT NOT NULL CHECK (toolkits_hash ~ '^[0-9a-f]{64}$'),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (agent_session_id, user_id)
);

CREATE TABLE IF NOT EXISTS chat_app_access (
  agent_session_id UUID NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  enabled_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (agent_session_id, user_id)
);

CREATE INDEX IF NOT EXISTS user_app_sessions_user_idx ON user_app_sessions (user_id);
CREATE INDEX IF NOT EXISTS chat_app_access_user_idx ON chat_app_access (user_id);
