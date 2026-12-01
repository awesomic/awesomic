
DO $$
DECLARE
  current_constraint text;
  current_target text;
BEGIN
  IF to_regclass('public.checkpoints') IS NULL
     OR to_regclass('public.agent_sessions') IS NULL
  THEN
    RETURN;
  END IF;

  SELECT c.conname, c.confrelid::regclass::text
    INTO current_constraint, current_target
    FROM pg_constraint c
    JOIN pg_attribute a
      ON a.attrelid = c.conrelid
     AND a.attnum = ANY(c.conkey)
   WHERE c.conrelid = 'public.checkpoints'::regclass
     AND c.contype = 'f'
     AND a.attname = 'session_id'
   LIMIT 1;

  IF current_target IS DISTINCT FROM 'agent_sessions' THEN
    IF current_constraint IS NOT NULL THEN
      EXECUTE format('ALTER TABLE checkpoints DROP CONSTRAINT %I', current_constraint);
    END IF;

    ALTER TABLE checkpoints
      ADD CONSTRAINT checkpoints_session_id_fkey
      FOREIGN KEY (session_id)
      REFERENCES agent_sessions(id)
      ON DELETE CASCADE
      NOT VALID;
  END IF;
END $$;
