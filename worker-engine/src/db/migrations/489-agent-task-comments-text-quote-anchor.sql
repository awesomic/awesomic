
ALTER TABLE agent_task_comments
  ADD COLUMN IF NOT EXISTS anchor_quote TEXT,
  ADD COLUMN IF NOT EXISTS anchor_prefix TEXT,
  ADD COLUMN IF NOT EXISTS anchor_suffix TEXT;

ALTER TABLE agent_task_comments DROP CONSTRAINT IF EXISTS agent_task_comments_text_quote_check;
ALTER TABLE agent_task_comments ADD CONSTRAINT agent_task_comments_text_quote_check CHECK (
  (anchor_quote IS NULL AND anchor_prefix IS NULL AND anchor_suffix IS NULL)
  OR (
    anchor_quote IS NOT NULL
    AND btrim(anchor_quote) <> ''
    AND char_length(anchor_quote) <= 2000
    AND anchor_prefix IS NOT NULL
    AND char_length(anchor_prefix) <= 64
    AND anchor_suffix IS NOT NULL
    AND char_length(anchor_suffix) <= 64
    AND node_id IS NULL
    AND x IS NULL
    AND y IS NULL
    AND parent_comment_id IS NULL
  )
) NOT VALID;
