
ALTER TABLE marketplace_human_briefs
  ADD COLUMN IF NOT EXISTS planner_description TEXT NULL;
