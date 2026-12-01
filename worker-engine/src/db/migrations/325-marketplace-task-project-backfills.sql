CREATE TABLE IF NOT EXISTS marketplace_task_project_backfills (
  team_id      UUID PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at  TIMESTAMPTZ,
  synced_tasks INTEGER NOT NULL DEFAULT 0 CHECK (synced_tasks >= 0),
  failed_tasks INTEGER NOT NULL DEFAULT 0 CHECK (failed_tasks >= 0),
  error        TEXT
);
