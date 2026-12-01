ALTER TABLE work_items DROP CONSTRAINT IF EXISTS work_items_assignee_shape_check;
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'work_items' AND column_name = 'preferred_talent_id') THEN
  UPDATE work_items SET assignee_kind='match' WHERE preferred_talent_id IS NOT NULL;
 END IF;
END $$;
ALTER TABLE work_items DROP COLUMN IF EXISTS preferred_talent_id;
ALTER TABLE work_items ADD CONSTRAINT work_items_assignee_shape_check CHECK(COALESCE((
 (assignee_kind IS NULL AND assignee_user_id IS NULL AND agent_provider IS NULL)
 OR (assignee_kind IN ('person','talent') AND assignee_user_id IS NOT NULL AND agent_provider IS NULL)
 OR (assignee_kind='agent' AND assignee_user_id IS NULL AND agent_provider IS NOT NULL)
 OR (assignee_kind='match' AND assignee_user_id IS NULL AND agent_provider IS NULL)
),FALSE));
