ALTER TABLE app_catalog
  ADD COLUMN IF NOT EXISTS description        TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  ADD COLUMN IF NOT EXISTS categories         TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS tools_count        INTEGER NOT NULL DEFAULT 0 CHECK (tools_count >= 0),
  ADD COLUMN IF NOT EXISTS usage_rank         INTEGER CHECK (usage_rank > 0),
  ADD COLUMN IF NOT EXISTS trust              TEXT NOT NULL DEFAULT 'beta' CHECK (trust IN ('verified', 'beta')),
  ADD COLUMN IF NOT EXISTS connectable        BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS unavailable_reason TEXT CHECK (unavailable_reason IN ('deprecated', 'removed', 'coming_soon', 'byo_oauth_only', 'auth_config_fields', 'unsupported_auth', 'instant_tool')),
  ADD COLUMN IF NOT EXISTS auth_scheme        TEXT CHECK (char_length(auth_scheme) BETWEEN 1 AND 64),
  ADD COLUMN IF NOT EXISTS synced_at          TIMESTAMPTZ;

ALTER TABLE app_catalog DROP CONSTRAINT IF EXISTS app_catalog_connectable_reason;
ALTER TABLE app_catalog
  ADD CONSTRAINT app_catalog_connectable_reason CHECK (connectable = (unavailable_reason IS NULL));

CREATE TABLE IF NOT EXISTS app_interest (
  toolkit    TEXT NOT NULL CHECK (toolkit ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (toolkit, user_id)
);
CREATE INDEX IF NOT EXISTS app_interest_user_idx ON app_interest (user_id);
