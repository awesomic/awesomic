CREATE TABLE IF NOT EXISTS agent_message_feedback (
  message_id UUID NOT NULL REFERENCES agent_messages(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  vote TEXT NOT NULL,
  result_kind TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (message_id, user_id),
  CONSTRAINT agent_message_feedback_vote_check CHECK (vote IN ('up', 'down'))
);
CREATE INDEX IF NOT EXISTS idx_agent_message_feedback_user ON agent_message_feedback (user_id);
CREATE INDEX IF NOT EXISTS idx_agent_message_feedback_kind_vote ON agent_message_feedback (result_kind, vote, created_at DESC);
