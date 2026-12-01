
DO $$
DECLARE
  current_target text;
BEGIN
  IF to_regclass('public.agent_messages') IS NULL
     OR to_regclass('public.legacy_agent_sessions') IS NULL
  THEN
    RETURN;
  END IF;

  SELECT confrelid::regclass::text
    INTO current_target
    FROM pg_constraint
   WHERE conrelid = 'public.agent_messages'::regclass
     AND conname = 'agent_messages_session_id_fkey'
     AND contype = 'f';

  IF current_target IS DISTINCT FROM 'legacy_agent_sessions' THEN
    IF current_target IS NOT NULL THEN
      ALTER TABLE agent_messages
        DROP CONSTRAINT agent_messages_session_id_fkey;
    END IF;

    ALTER TABLE agent_messages
      ADD CONSTRAINT agent_messages_session_id_fkey
      FOREIGN KEY (session_id)
      REFERENCES legacy_agent_sessions(id)
      ON DELETE CASCADE
      NOT VALID;
  END IF;
END $$;
