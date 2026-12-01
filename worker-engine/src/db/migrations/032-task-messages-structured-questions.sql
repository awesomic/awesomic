ALTER TABLE task_messages DROP CONSTRAINT IF EXISTS task_messages_message_type_check;
ALTER TABLE task_messages ADD CONSTRAINT task_messages_message_type_check
  CHECK (message_type IN ('text', 'brief_proposal', 'system', 'structured_questions'));
