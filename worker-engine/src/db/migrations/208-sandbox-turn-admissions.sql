CREATE TABLE IF NOT EXISTS sandbox_turn_admissions (
  session_id UUID NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  turn_id UUID NOT NULL,
  admitted_at TIMESTAMPTZ,
  recovery_claimed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (session_id, turn_id)
);
