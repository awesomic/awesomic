CREATE TABLE IF NOT EXISTS user_github_connections (
  user_id         UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  encrypted_token TEXT NOT NULL,
  token_last4     TEXT NOT NULL CHECK (char_length(token_last4) BETWEEN 1 AND 4),
  github_user_id  BIGINT NOT NULL,
  github_login    TEXT NOT NULL CHECK (github_login <> ''),
  commit_name     TEXT NOT NULL CHECK (commit_name <> ''),
  commit_email    TEXT NOT NULL CHECK (commit_email <> ''),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
