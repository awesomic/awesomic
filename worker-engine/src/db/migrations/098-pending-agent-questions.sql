
ALTER TABLE agent_sessions DROP CONSTRAINT IF EXISTS agent_sessions_status_check;
ALTER TABLE agent_sessions
  ADD CONSTRAINT agent_sessions_status_check
  CHECK (status IN ('idle', 'running', 'awaiting_user', 'interrupted', 'error', 'archived'));

DROP INDEX IF EXISTS agent_sessions_status_idx;
CREATE INDEX IF NOT EXISTS agent_sessions_status_idx
  ON agent_sessions (status)
  WHERE status IN ('running', 'awaiting_user', 'interrupted', 'error');

ALTER TABLE agent_messages DROP CONSTRAINT IF EXISTS agent_messages_message_type_check;
ALTER TABLE agent_messages
  ADD CONSTRAINT agent_messages_message_type_check
  CHECK (message_type IN (
    'message', 'thinking', 'tool_use', 'tool_result',
    'agent_question', 'agent_answer',
    'file_write', 'sub_agent', 'lifecycle', 'error'
  ));

CREATE TABLE IF NOT EXISTS pending_agent_questions (
  id                   UUID PRIMARY KEY,
  session_id           UUID NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  task_id              UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  tool_use_id          TEXT,
  header               TEXT NOT NULL,
  question             TEXT NOT NULL,
  options              JSONB NOT NULL DEFAULT '[]'::jsonb,
  multi_select         BOOLEAN NOT NULL DEFAULT FALSE,
  allow_free_text      BOOLEAN NOT NULL DEFAULT TRUE,
  status               TEXT NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'answered')),
  selected_option_ids  TEXT[] NOT NULL DEFAULT '{}'::text[],
  free_text            TEXT,
  asked_message_id     UUID REFERENCES agent_messages(id) ON DELETE SET NULL,
  answered_message_id  UUID REFERENCES agent_messages(id) ON DELETE SET NULL,
  resume_enqueued_at   TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  answered_at          TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS pending_agent_questions_session_pending_idx
  ON pending_agent_questions (session_id, created_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS pending_agent_questions_task_idx
  ON pending_agent_questions (task_id, created_at DESC);
