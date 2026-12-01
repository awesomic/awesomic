DROP TRIGGER IF EXISTS trg_tasks_engine_immutable ON tasks;
DROP FUNCTION IF EXISTS tasks_engine_immutable();
ALTER TABLE tasks DROP COLUMN IF EXISTS engine;
