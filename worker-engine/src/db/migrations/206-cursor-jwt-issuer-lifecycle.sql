
CREATE TABLE IF NOT EXISTS cursor_jwt_issuers (
  issuer_key   TEXT PRIMARY KEY CHECK (issuer_key LIKE 'sandbox:%'),
  turn_id     UUID NOT NULL,
  sandbox_name TEXT NOT NULL CHECK (sandbox_name <> ''),
  lease_owner UUID NOT NULL,
  lease_expires_at TIMESTAMPTZ NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  closed_at   TIMESTAMPTZ,
  close_reason TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (turn_id) REFERENCES agent_messages(id) ON DELETE CASCADE,
  CHECK ((closed_at IS NULL AND close_reason IS NULL) OR (closed_at IS NOT NULL AND close_reason IS NOT NULL))
);

ALTER TABLE cursor_jwt_issuers
  DROP COLUMN IF EXISTS session_id;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'cursor_jwt_issuers'::regclass
      AND conname = 'cursor_jwt_issuers_turn_id_fkey'
  ) THEN
    ALTER TABLE cursor_jwt_issuers
      ADD CONSTRAINT cursor_jwt_issuers_turn_id_fkey
      FOREIGN KEY (turn_id) REFERENCES agent_messages(id) ON DELETE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS cursor_jwt_issuers_active_turn_idx
  ON cursor_jwt_issuers (turn_id)
  WHERE closed_at IS NULL;

CREATE INDEX IF NOT EXISTS cursor_jwt_issuers_active_expiry_idx
  ON cursor_jwt_issuers (lease_expires_at)
  WHERE closed_at IS NULL;
