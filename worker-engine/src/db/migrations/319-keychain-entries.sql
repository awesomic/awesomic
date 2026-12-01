CREATE TABLE IF NOT EXISTS keychain_entries (
  id            UUID PRIMARY KEY,
  team_id       UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  scope_type    TEXT NOT NULL CHECK (scope_type IN ('team', 'user', 'project')),
  scope_id      UUID NOT NULL,
  name          TEXT NOT NULL CHECK (name ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  ciphertext    TEXT NOT NULL,
  masked_tail   TEXT CHECK (char_length(masked_tail) = 4),
  description   TEXT CHECK (char_length(description) <= 500),
  sealed        BOOLEAN NOT NULL DEFAULT FALSE,
  sealed_host   TEXT,
  sealed_header TEXT,
  updated_by    UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT keychain_entries_scope_name_key UNIQUE (scope_type, scope_id, name),
  CONSTRAINT keychain_entries_sealed_shape CHECK (
    (sealed = FALSE AND sealed_host IS NULL AND sealed_header IS NULL)
    OR (sealed = TRUE AND scope_type <> 'user' AND sealed_host IS NOT NULL AND sealed_header IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS keychain_entries_team_idx ON keychain_entries (team_id);
