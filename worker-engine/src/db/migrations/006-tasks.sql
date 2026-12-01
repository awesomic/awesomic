
CREATE TABLE tasks (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title       TEXT NOT NULL,
  brief       TEXT NOT NULL DEFAULT '',
  role        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'running', 'review', 'completed', 'failed')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO tasks (id, title, brief, role, status, created_at)
SELECT DISTINCT ON (r.task_id)
  r.task_id,
  COALESCE(
    (SELECT s.input->>'brief' FROM steps s WHERE s.run_id = r.id ORDER BY s.started_at NULLS LAST LIMIT 1),
    'Imported task'
  ),
  COALESCE(
    (SELECT s.input->>'brief' FROM steps s WHERE s.run_id = r.id ORDER BY s.started_at NULLS LAST LIMIT 1),
    ''
  ),
  r.role,
  CASE r.status
    WHEN 'completed' THEN 'completed'
    WHEN 'failed' THEN 'failed'
    WHEN 'running' THEN 'running'
    WHEN 'waiting_review' THEN 'review'
    ELSE 'draft'
  END,
  r.started_at
FROM runs r
WHERE r.task_id IS NOT NULL
ORDER BY r.task_id, r.started_at ASC;

ALTER TABLE runs
  ADD CONSTRAINT fk_runs_task
  FOREIGN KEY (task_id) REFERENCES tasks(id);

CREATE INDEX idx_tasks_status ON tasks(status) WHERE status NOT IN ('completed', 'failed');
CREATE INDEX idx_tasks_created ON tasks(created_at DESC);

CREATE TRIGGER trg_tasks_updated_at BEFORE UPDATE ON tasks
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
