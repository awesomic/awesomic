
CREATE TABLE figma_oauth_tokens (
  user_id              uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  access_token         text NOT NULL,                -- AES-256-GCM ciphertext
  refresh_token        text NOT NULL,                -- AES-256-GCM ciphertext
  figma_user_id        text NOT NULL,                -- Figma's user id from token response
  figma_user_handle    text,                         -- For "Connected as @handle" UI label
  expires_at           timestamptz NOT NULL,
  scopes               text[] NOT NULL DEFAULT '{}',
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_figma_oauth_tokens_figma_user_id ON figma_oauth_tokens (figma_user_id);

CREATE INDEX idx_figma_oauth_tokens_expires_at ON figma_oauth_tokens (expires_at);
