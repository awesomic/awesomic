ALTER TABLE teams DROP CONSTRAINT IF EXISTS teams_allowed_agent_models_check;
ALTER TABLE teams DROP COLUMN IF EXISTS allowed_agent_models;
