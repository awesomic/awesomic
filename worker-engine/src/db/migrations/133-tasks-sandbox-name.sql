
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS sandbox_name TEXT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS tasks_sandbox_name_idx
  ON tasks (sandbox_name)
  WHERE sandbox_name IS NOT NULL;
