
ALTER TABLE imports
  ADD COLUMN status TEXT NOT NULL DEFAULT 'ready'
    CHECK (status IN ('pending', 'ready', 'failed')),
  ADD COLUMN status_message TEXT;

CREATE INDEX imports_pending_task_idx
  ON imports (task_id)
  WHERE status = 'pending';

CREATE INDEX imports_pending_created_idx
  ON imports (created_at)
  WHERE status = 'pending';
