
UPDATE teams
SET feature_flags = COALESCE(feature_flags, '{}'::jsonb) || jsonb_build_object('chat_v1', true)
WHERE NOT (COALESCE(feature_flags, '{}'::jsonb) ? 'chat_v1');

ALTER TABLE teams
  ALTER COLUMN feature_flags SET DEFAULT '{"projects": true, "chat_v1": true}'::jsonb;
