CREATE TABLE IF NOT EXISTS agent_turn_settlements (
  session_id UUID NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  turn_id UUID NOT NULL,
  state TEXT NOT NULL,
  reply_message_id UUID,
  resume_attempts INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  PRIMARY KEY (session_id, turn_id),

  CONSTRAINT agent_turn_settlements_state_check
    CHECK (state IN ('settlement_pending', 'settled', 'settlement_failed', 'archived')),
  CONSTRAINT agent_turn_settlements_reply_known_check
    CHECK (reply_message_id IS NOT NULL),
  CONSTRAINT agent_turn_settlements_attempts_bounded_check
    CHECK (resume_attempts BETWEEN 0 AND 1000)
);

CREATE INDEX IF NOT EXISTS agent_turn_settlements_pending_idx
  ON agent_turn_settlements (created_at)
  WHERE state = 'settlement_pending';
