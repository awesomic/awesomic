
ALTER TABLE cursor_jwt_issuers
  ADD COLUMN owner_kind TEXT NOT NULL DEFAULT 'agent_turn',
  ADD COLUMN refresh_run_id UUID REFERENCES personal_memory_refresh_runs(id) ON DELETE CASCADE,
  ADD COLUMN refresh_attempt_id UUID;

ALTER TABLE cursor_jwt_issuers
  ALTER COLUMN turn_id DROP NOT NULL,
  ADD CONSTRAINT cursor_jwt_issuers_exact_owner_check CHECK (
    (owner_kind = 'agent_turn' AND turn_id IS NOT NULL
      AND refresh_run_id IS NULL AND refresh_attempt_id IS NULL)
    OR
    (owner_kind = 'memory_refresh' AND turn_id IS NULL
      AND refresh_run_id IS NOT NULL AND refresh_attempt_id IS NOT NULL)
  );

ALTER TABLE personal_memory_refresh_runs
  ADD COLUMN provider_admitted_at TIMESTAMPTZ;

CREATE INDEX cursor_jwt_issuers_active_refresh_idx
  ON cursor_jwt_issuers (refresh_run_id, refresh_attempt_id)
  WHERE owner_kind = 'memory_refresh' AND closed_at IS NULL;
