
CREATE TABLE IF NOT EXISTS agent_messages (
  id            UUID PRIMARY KEY,
  session_id    UUID NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  seq           BIGINT NOT NULL,
  role          TEXT NOT NULL
                CHECK (role IN ('user', 'assistant', 'system', 'tool')),
  message_type  TEXT NOT NULL
                CHECK (message_type IN (
                  'message', 'thinking', 'tool_use', 'tool_result',
                  'file_write', 'sub_agent', 'lifecycle', 'error'
                )),
  content       JSONB NOT NULL,
  parent_id     UUID REFERENCES agent_messages(id) ON DELETE SET NULL,
  subagent_id   TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT agent_messages_seq_per_session UNIQUE (session_id, seq)
);

CREATE INDEX IF NOT EXISTS agent_messages_session_seq_idx
  ON agent_messages (session_id, seq);

CREATE INDEX IF NOT EXISTS agent_messages_session_created_idx
  ON agent_messages (session_id, created_at);

CREATE INDEX IF NOT EXISTS agent_messages_parent_idx
  ON agent_messages (parent_id)
  WHERE parent_id IS NOT NULL;
