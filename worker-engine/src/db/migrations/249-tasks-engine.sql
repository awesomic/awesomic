
ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS engine TEXT NOT NULL DEFAULT 'classic'
    CHECK (engine IN ('classic', 'thin'));

CREATE OR REPLACE FUNCTION tasks_engine_immutable() RETURNS TRIGGER AS $$
BEGIN
  IF OLD.engine IS DISTINCT FROM NEW.engine THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'TASK_ENGINE_IMMUTABLE';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_tasks_engine_immutable
  BEFORE UPDATE OF engine ON tasks
  FOR EACH ROW EXECUTE FUNCTION tasks_engine_immutable();
