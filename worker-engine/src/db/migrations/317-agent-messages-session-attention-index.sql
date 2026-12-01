CREATE INDEX agent_messages_session_attention_idx
  ON agent_messages (session_id, created_at DESC)
  WHERE message_type IN ('agent_question', 'error');
