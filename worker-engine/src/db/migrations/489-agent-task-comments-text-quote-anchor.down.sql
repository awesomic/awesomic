ALTER TABLE agent_task_comments DROP CONSTRAINT IF EXISTS agent_task_comments_text_quote_check;
ALTER TABLE agent_task_comments
  DROP COLUMN IF EXISTS anchor_suffix,
  DROP COLUMN IF EXISTS anchor_prefix,
  DROP COLUMN IF EXISTS anchor_quote;
