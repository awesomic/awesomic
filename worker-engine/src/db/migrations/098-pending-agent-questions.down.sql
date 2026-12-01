DROP INDEX IF EXISTS pending_agent_questions_task_idx;
DROP INDEX IF EXISTS pending_agent_questions_session_pending_idx;
DROP TABLE IF EXISTS pending_agent_questions;

DELETE FROM agent_messages WHERE message_type IN ('agent_question', 'agent_answer');

UPDATE agent_sessions SET status = 'idle' WHERE status = 'awaiting_user';
ALTER TABLE agent_sessions DROP CONSTRAINT IF EXISTS agent_sessions_status_check;
ALTER TABLE agent_sessions
  ADD CONSTRAINT agent_sessions_status_check
  CHECK (status IN ('idle', 'running', 'interrupted', 'error', 'archived'));

DROP INDEX IF EXISTS agent_sessions_status_idx;
CREATE INDEX IF NOT EXISTS agent_sessions_status_idx
  ON agent_sessions (status)
  WHERE status IN ('running', 'interrupted', 'error');

ALTER TABLE agent_messages DROP CONSTRAINT IF EXISTS agent_messages_message_type_check;
ALTER TABLE agent_messages
  ADD CONSTRAINT agent_messages_message_type_check
  CHECK (message_type IN (
    'message', 'thinking', 'tool_use', 'tool_result',
    'file_write', 'sub_agent', 'lifecycle', 'error'
  ));
