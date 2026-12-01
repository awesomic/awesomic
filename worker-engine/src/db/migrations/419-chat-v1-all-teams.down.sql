ALTER TABLE teams
  ALTER COLUMN feature_flags SET DEFAULT '{"projects": true}'::jsonb;
