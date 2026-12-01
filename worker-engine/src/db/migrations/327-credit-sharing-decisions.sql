ALTER TABLE team_credit_sharing
  ADD COLUMN IF NOT EXISTS decision_state TEXT NOT NULL DEFAULT 'pending'
    CHECK (decision_state IN ('pending', 'decided', 'deferred')),
  ADD COLUMN IF NOT EXISTS eligible_checked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS team_credit_sharing_history (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id        UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  share_percent  SMALLINT NOT NULL,
  decision_state TEXT NOT NULL,
  eligible       BOOLEAN NOT NULL,
  reason         TEXT NOT NULL CHECK (reason IN ('share_changed', 'deferred', 'eligibility_changed')),
  changed_by     UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_team_credit_sharing_history_team
  ON team_credit_sharing_history(team_id, created_at DESC);
