ALTER TABLE agent_sessions
  ADD COLUMN IF NOT EXISTS push_terminal_transition_seq BIGINT NOT NULL DEFAULT 0;

DO $$
DECLARE
  actual_type TEXT;
  actual_not_null BOOLEAN;
  actual_default TEXT;
  actual_check TEXT;
  actual_check_validated BOOLEAN;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod),
         a.attnotnull,
         pg_get_expr(d.adbin, d.adrelid)
    INTO actual_type, actual_not_null, actual_default
    FROM pg_attribute a
    LEFT JOIN pg_attrdef d
      ON d.adrelid = a.attrelid
     AND d.adnum = a.attnum
   WHERE a.attrelid = 'agent_sessions'::regclass
     AND a.attname = 'push_terminal_transition_seq'
     AND a.attnum > 0
     AND NOT a.attisdropped;

  IF NOT FOUND
     OR actual_type IS DISTINCT FROM 'bigint'
     OR actual_not_null IS DISTINCT FROM TRUE
     OR actual_default IS DISTINCT FROM '0'
  THEN
    RAISE EXCEPTION 'agent_sessions.push_terminal_transition_seq must be BIGINT NOT NULL DEFAULT 0';
  END IF;

  SELECT pg_get_constraintdef(oid), convalidated
    INTO actual_check, actual_check_validated
    FROM pg_constraint
   WHERE conname = 'agent_sessions_push_terminal_transition_seq_nonnegative'
     AND conrelid = 'agent_sessions'::regclass;

  IF NOT FOUND THEN
    ALTER TABLE agent_sessions
      ADD CONSTRAINT agent_sessions_push_terminal_transition_seq_nonnegative
      CHECK (push_terminal_transition_seq >= 0);
  ELSIF actual_check IS DISTINCT FROM 'CHECK ((push_terminal_transition_seq >= 0))'
     OR actual_check_validated IS DISTINCT FROM TRUE
  THEN
    RAISE EXCEPTION 'agent_sessions_push_terminal_transition_seq_nonnegative must be the validated nonnegative check';
  END IF;
END;
$$;
