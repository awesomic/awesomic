
CREATE TABLE IF NOT EXISTS checkpoints (
  id                   UUID PRIMARY KEY,
  task_id              UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  session_id           UUID REFERENCES agent_sessions(id) ON DELETE CASCADE,
  parent_checkpoint_id UUID REFERENCES checkpoints(id) ON DELETE SET NULL,
  cwd_snapshot_path    TEXT NOT NULL,
  preview_path         TEXT,
  triggered_by         TEXT NOT NULL DEFAULT 'user'
                       CHECK (triggered_by IN ('user', 'agent', 'imported')),
  note                 TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS checkpoints_task_created_idx
  ON checkpoints (task_id, created_at DESC);

CREATE INDEX IF NOT EXISTS checkpoints_session_created_idx
  ON checkpoints (session_id, created_at DESC);
