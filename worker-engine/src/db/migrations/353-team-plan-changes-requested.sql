ALTER TABLE team_plan_changes
  ADD COLUMN IF NOT EXISTS requested_changes JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(requested_changes) = 'array');
