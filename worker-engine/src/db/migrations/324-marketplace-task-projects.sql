ALTER TABLE teams ADD COLUMN IF NOT EXISTS shared_credits_enabled BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE projects ADD COLUMN IF NOT EXISTS marketplace_task_hash TEXT UNIQUE;

ALTER TABLE project_collaborators
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual'
  CHECK (source IN ('manual', 'marketplace_assignment'));

CREATE TABLE IF NOT EXISTS marketplace_task_assignments (
  task_hash             TEXT NOT NULL REFERENCES projects(marketplace_task_hash) ON DELETE CASCADE,
  marketplace_talent_id BIGINT NOT NULL CHECK (marketplace_talent_id > 0),
  role                  TEXT NOT NULL CHECK (role IN ('primary', 'alternative', 'replacement')),
  confirmed_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (task_hash, marketplace_talent_id)
);
CREATE INDEX IF NOT EXISTS idx_marketplace_task_assignments_talent
  ON marketplace_task_assignments(marketplace_talent_id);
