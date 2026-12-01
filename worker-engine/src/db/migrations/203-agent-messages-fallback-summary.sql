
ALTER TABLE agent_messages DROP CONSTRAINT IF EXISTS agent_messages_message_type_check;

ALTER TABLE agent_messages
  ADD CONSTRAINT agent_messages_message_type_check
  CHECK (message_type IN (
    'lifecycle', 'message', 'thinking', 'tool_use', 'tool_result',
    'agent_question', 'agent_answer', 'file_write', 'sub_agent',
    'compact_boundary', 'model_fallback', 'tool_summary', 'boot_note', 'error'
  )) NOT VALID;
