
CREATE TABLE imports (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id     UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  type        TEXT NOT NULL
              CHECK (type IN ('figma','github','web_grab','code_folder','skill','design_system','project')),
  label       TEXT NOT NULL,
  payload     JSONB NOT NULL,
  size_bytes  BIGINT NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX imports_task_created_idx ON imports(task_id, created_at DESC);
