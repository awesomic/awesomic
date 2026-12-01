ALTER TABLE agent_sessions
  DROP CONSTRAINT IF EXISTS agent_sessions_push_terminal_transition_seq_nonnegative,
  DROP COLUMN IF EXISTS push_terminal_transition_seq;
