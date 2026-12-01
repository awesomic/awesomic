ALTER TABLE team_plan_requests
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'agent'
    CHECK (kind IN ('agent', 'talent'));
