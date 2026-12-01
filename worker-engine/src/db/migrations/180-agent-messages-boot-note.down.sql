
DELETE FROM agent_messages WHERE message_type = 'boot_note';

ALTER TABLE agent_messages DROP CONSTRAINT IF EXISTS agent_messages_message_type_check;

ALTER TABLE agent_messages
  ADD CONSTRAINT agent_messages_message_type_check
  CHECK (message_type IN (
    'message', 'thinking', 'tool_use', 'tool_result',
    'agent_question', 'agent_answer',
    'file_write', 'sub_agent', 'lifecycle', 'error', 'compact_boundary'
  ));
