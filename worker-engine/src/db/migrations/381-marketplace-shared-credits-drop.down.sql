
ALTER TABLE teams ADD COLUMN IF NOT EXISTS shared_credits_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS marketplace_task_hash TEXT UNIQUE;
CREATE TABLE IF NOT EXISTS marketplace_task_assignments (
  task_hash             TEXT NOT NULL REFERENCES projects(marketplace_task_hash) ON DELETE CASCADE,
  marketplace_talent_id BIGINT NOT NULL CHECK (marketplace_talent_id > 0),
  role                  TEXT NOT NULL CHECK (role IN ('primary', 'alternative', 'replacement')),
  confirmed_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (task_hash, marketplace_talent_id)
);
CREATE INDEX IF NOT EXISTS idx_marketplace_task_assignments_talent
  ON marketplace_task_assignments(marketplace_talent_id);

CREATE TABLE IF NOT EXISTS marketplace_task_project_backfills (
  team_id      UUID PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at  TIMESTAMPTZ,
  synced_tasks INTEGER NOT NULL DEFAULT 0 CHECK (synced_tasks >= 0),
  failed_tasks INTEGER NOT NULL DEFAULT 0 CHECK (failed_tasks >= 0),
  error        TEXT
);

CREATE TABLE IF NOT EXISTS team_credit_sharing (
  team_id             UUID PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  share_percent       SMALLINT NOT NULL DEFAULT 0 CHECK (share_percent BETWEEN 0 AND 100 AND share_percent % 10 = 0),
  eligible            BOOLEAN NOT NULL DEFAULT FALSE,
  decision_state      TEXT NOT NULL DEFAULT 'pending'
    CHECK (decision_state IN ('pending', 'decided', 'deferred')),
  eligible_checked_at TIMESTAMPTZ,
  updated_by          UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS credit_pool TEXT NOT NULL DEFAULT 'client';
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'usage_records_credit_pool_check' AND conrelid = 'usage_records'::regclass
  ) THEN
    ALTER TABLE usage_records
      ADD CONSTRAINT usage_records_credit_pool_check CHECK (credit_pool IN ('client', 'talents')) NOT VALID;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS credit_pool_holds (
  session_id UUID PRIMARY KEY REFERENCES agent_sessions(id) ON DELETE CASCADE,
  team_id    UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  amount_usd NUMERIC(12, 2) NOT NULL CHECK (amount_usd >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_credit_pool_holds_team ON credit_pool_holds(team_id);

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
