CREATE TABLE IF NOT EXISTS app_catalog (
  toolkit        TEXT PRIMARY KEY CHECK (toolkit ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  name           TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  logo_url       TEXT NOT NULL,
  connect_kind   TEXT NOT NULL CHECK (connect_kind IN ('oauth', 'api_key', 'none')),
  auth_config_id TEXT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_app_connections (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider            TEXT NOT NULL DEFAULT 'composio' CHECK (provider IN ('composio')),
  toolkit             TEXT NOT NULL REFERENCES app_catalog(toolkit),
  external_account_id TEXT UNIQUE,
  queue_id            UUID,
  expires_at          TIMESTAMPTZ,
  account_label       TEXT CHECK (char_length(account_label) <= 200),
  status              TEXT NOT NULL CHECK (status IN ('pending', 'active', 'expired', 'revoked', 'failed', 'unsupported')),
  enabled             BOOLEAN NOT NULL DEFAULT TRUE,
  last_used_at        TIMESTAMPTZ,
  last_error_code     TEXT CHECK (char_length(last_error_code) <= 64),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT user_app_connections_pending_shape CHECK (
    status <> 'pending' OR (queue_id IS NOT NULL AND expires_at IS NOT NULL AND external_account_id IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS user_app_connections_one_live_idx
  ON user_app_connections (user_id, toolkit)
  WHERE status IN ('active', 'expired');
CREATE INDEX IF NOT EXISTS user_app_connections_user_idx
  ON user_app_connections (user_id, created_at DESC);
