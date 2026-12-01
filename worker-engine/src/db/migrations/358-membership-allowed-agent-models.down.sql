ALTER TABLE memberships DROP CONSTRAINT IF EXISTS memberships_allowed_agent_models_check;
ALTER TABLE memberships DROP COLUMN IF EXISTS allowed_agent_models;
