ALTER TABLE work_items ADD COLUMN IF NOT EXISTS preferred_talent_id TEXT;
ALTER TABLE work_items DROP CONSTRAINT IF EXISTS work_items_preferred_talent_id_check;
ALTER TABLE work_items ADD CONSTRAINT work_items_preferred_talent_id_check CHECK (preferred_talent_id IS NULL OR preferred_talent_id ~ '^[0-9]{1,20}$');
ALTER TABLE work_items DROP CONSTRAINT IF EXISTS work_items_assignee_shape_check;
ALTER TABLE work_items ADD CONSTRAINT work_items_assignee_shape_check CHECK (COALESCE((
 (assignee_kind IS NULL AND assignee_user_id IS NULL AND agent_provider IS NULL AND preferred_talent_id IS NULL)
 OR (assignee_kind='person' AND assignee_user_id IS NOT NULL AND agent_provider IS NULL AND preferred_talent_id IS NULL)
 OR (assignee_kind='talent' AND agent_provider IS NULL AND ((assignee_user_id IS NOT NULL AND preferred_talent_id IS NULL) OR (assignee_user_id IS NULL AND preferred_talent_id IS NOT NULL)))
 OR (assignee_kind='agent' AND assignee_user_id IS NULL AND agent_provider IS NOT NULL AND preferred_talent_id IS NULL)
 OR (assignee_kind='match' AND assignee_user_id IS NULL AND agent_provider IS NULL AND preferred_talent_id IS NULL)
),FALSE));
