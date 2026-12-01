CREATE INDEX agent_messages_project_chat_pending_idx
  ON agent_messages (created_at ASC, seq ASC, session_id)
  WHERE role = 'assistant'
    AND message_type = 'message'
    AND content->'agentPost'->>'destinationTurnId' IS NOT NULL;

CREATE INDEX agent_messages_project_chat_delivery_lookup_idx
  ON agent_messages (session_id, (id::text))
  WHERE role = 'user';
