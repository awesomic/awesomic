DELETE FROM gallery_media_optimize_jobs WHERE skill_id IS NOT NULL;
DROP INDEX IF EXISTS gallery_media_optimize_jobs_skill_source_key;
ALTER TABLE gallery_media_optimize_jobs
  DROP CONSTRAINT IF EXISTS gallery_media_optimize_jobs_one_owner,
  DROP CONSTRAINT IF EXISTS gallery_media_optimize_jobs_media_column_check,
  ADD CONSTRAINT gallery_media_optimize_jobs_media_column_check
    CHECK (media_column IN ('thumbnail_url', 'submitted_url', 'motion_url')),
  ALTER COLUMN gallery_item_id SET NOT NULL,
  DROP COLUMN IF EXISTS skill_id;
ALTER TABLE skills
  DROP COLUMN IF EXISTS cover_poster_url,
  DROP COLUMN IF EXISTS cover_url;

DROP TABLE IF EXISTS app_call_log;
DROP TABLE IF EXISTS user_app_scopes;

DELETE FROM content_reports WHERE target_type = 'skill';
ALTER TABLE content_reports DROP CONSTRAINT IF EXISTS content_reports_target_type_check;
ALTER TABLE content_reports ADD CONSTRAINT content_reports_target_type_check
  CHECK (target_type IN ('gallery_item', 'user_profile', 'agent_preview', 'agent_message'));

DELETE FROM skill_bindings WHERE scope_type = 'user';
ALTER TABLE skill_bindings DROP CONSTRAINT IF EXISTS skill_bindings_scope_type_check;
ALTER TABLE skill_bindings ADD CONSTRAINT skill_bindings_scope_type_check
  CHECK (scope_type IN ('team', 'project', 'task', 'prompt', 'agent'));

ALTER TABLE skills DROP COLUMN IF EXISTS kind;
DROP TABLE IF EXISTS explore_featured;
