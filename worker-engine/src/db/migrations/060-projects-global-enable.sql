
UPDATE teams
SET feature_flags = COALESCE(feature_flags, '{}'::jsonb) || jsonb_build_object('projects', true);

ALTER TABLE teams
  ALTER COLUMN feature_flags SET DEFAULT '{"projects": true}'::jsonb;
