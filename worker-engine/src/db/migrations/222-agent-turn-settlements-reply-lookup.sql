CREATE INDEX IF NOT EXISTS agent_turn_settlements_reply_idx
  ON agent_turn_settlements (session_id, reply_message_id);
