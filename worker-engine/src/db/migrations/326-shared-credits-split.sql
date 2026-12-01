CREATE TABLE IF NOT EXISTS team_credit_sharing (
  team_id       UUID PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  share_percent SMALLINT NOT NULL DEFAULT 0 CHECK (share_percent BETWEEN 0 AND 100 AND share_percent % 10 = 0),
  eligible      BOOLEAN NOT NULL DEFAULT FALSE
);

ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS credit_pool TEXT NOT NULL DEFAULT 'client';
ALTER TABLE usage_records
  ADD CONSTRAINT usage_records_credit_pool_check CHECK (credit_pool IN ('client', 'talents')) NOT VALID;

CREATE TABLE IF NOT EXISTS credit_pool_holds (
  session_id UUID PRIMARY KEY REFERENCES agent_sessions(id) ON DELETE CASCADE,
  team_id    UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  amount_usd NUMERIC(12, 2) NOT NULL CHECK (amount_usd >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_credit_pool_holds_team ON credit_pool_holds(team_id);
