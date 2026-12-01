CREATE INDEX agent_messages_session_message_idx
  ON agent_messages (session_id, created_at DESC)
  WHERE message_type = 'message';
