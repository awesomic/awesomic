BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM account_deletion_operations WHERE state <> 'preview')
     OR EXISTS (SELECT 1 FROM provider_auth_selections WHERE identity_detached_at IS NOT NULL)
     OR EXISTS (SELECT 1 FROM project_messages WHERE author_detached_reason = 'account_deleted')
     OR EXISTS (SELECT 1 FROM agent_task_comments WHERE author_detached_reason = 'account_deleted')
     OR EXISTS (SELECT 1 FROM element_comments WHERE author_detached_reason = 'account_deleted')
     OR EXISTS (SELECT 1 FROM video_comments WHERE author_detached_reason = 'account_deleted')
     OR EXISTS (SELECT 1 FROM agent_messages WHERE content->'author' = '{"detached":true}'::jsonb)
     OR EXISTS (SELECT 1 FROM project_workspace_rollout_state WHERE last_actor_kind = 'detached')
     OR EXISTS (SELECT 1 FROM project_workspace_rollout_events WHERE actor_kind = 'detached')
     OR EXISTS (SELECT 1 FROM project_workspace_rollout_plans WHERE actor_kind = 'detached')
     OR EXISTS (SELECT 1 FROM project_workspace_repair_operations WHERE actor_kind = 'detached') THEN
    RAISE EXCEPTION 'cannot roll back account deletion identity markers after an admitted deletion';
  END IF;
END $$;

ALTER TABLE sessions DROP COLUMN impersonated_by_user_id;

DROP INDEX idx_gallery_added_by;
DROP INDEX idx_forum_comments_created_by;
DROP INDEX idx_forum_posts_created_by;
DROP INDEX idx_video_projects_created_by;
DROP INDEX idx_projects_created_by;
DROP INDEX idx_provider_auth_selections_actor_user_id_snapshot;
DROP INDEX idx_video_comments_author_id;

ALTER TABLE agent_messages DROP CONSTRAINT agent_messages_detached_author_check;

UPDATE project_workspace_rollout_state
   SET last_actor_kind = 'system'
 WHERE last_actor_kind = 'detached';
UPDATE project_workspace_rollout_events
   SET actor_kind = 'system'
 WHERE actor_kind = 'detached';
UPDATE project_workspace_rollout_plans
   SET actor_kind = 'system'
 WHERE actor_kind = 'detached';
UPDATE project_workspace_repair_operations
   SET actor_kind = 'system'
 WHERE actor_kind = 'detached';

ALTER TABLE project_workspace_repair_operations
  DROP CONSTRAINT project_workspace_repair_operations_actor_kind_check,
  DROP CONSTRAINT project_workspace_repair_operations_check,
  ADD CONSTRAINT project_workspace_repair_operations_actor_kind_check CHECK (actor_kind IN ('user', 'system')),
  ADD CONSTRAINT project_workspace_repair_operations_check CHECK (
    (actor_kind = 'user' AND actor_user_id IS NOT NULL)
    OR (actor_kind = 'system' AND actor_user_id IS NULL)
  );

ALTER TABLE project_workspace_rollout_plans
  DROP CONSTRAINT project_workspace_rollout_plans_actor_kind_check,
  DROP CONSTRAINT project_workspace_rollout_plans_check,
  ADD CONSTRAINT project_workspace_rollout_plans_actor_kind_check CHECK (actor_kind IN ('user', 'system')),
  ADD CONSTRAINT project_workspace_rollout_plans_check CHECK (
    (actor_kind = 'user' AND actor_user_id IS NOT NULL)
    OR (actor_kind = 'system' AND actor_user_id IS NULL)
  );

ALTER TABLE project_workspace_rollout_events
  DROP CONSTRAINT project_workspace_rollout_events_actor_kind_check,
  DROP CONSTRAINT project_workspace_rollout_events_actor_check,
  ADD CONSTRAINT project_workspace_rollout_events_actor_kind_check CHECK (actor_kind IN ('user', 'system')),
  ADD CONSTRAINT project_workspace_rollout_events_actor_check CHECK (
    (actor_kind = 'user' AND actor_user_id IS NOT NULL)
    OR (actor_kind = 'system' AND actor_user_id IS NULL)
  );

ALTER TABLE project_workspace_rollout_state
  DROP CONSTRAINT project_workspace_rollout_state_last_actor_kind_check,
  DROP CONSTRAINT project_workspace_rollout_state_actor_check,
  ADD CONSTRAINT project_workspace_rollout_state_last_actor_kind_check CHECK (last_actor_kind IN ('user', 'system')),
  ADD CONSTRAINT project_workspace_rollout_state_actor_check CHECK (
    (last_actor_kind = 'user' AND last_actor_user_id IS NOT NULL)
    OR (last_actor_kind = 'system' AND last_actor_user_id IS NULL)
  );

ALTER TABLE provider_auth_selections
  DROP CONSTRAINT provider_auth_selections_source_snapshot_check,
  ALTER COLUMN actor_user_id_snapshot SET NOT NULL,
  ADD CONSTRAINT provider_auth_selections_source_snapshot_check CHECK (
    (
      auth_source = 'user_subscription'
      AND funding_source = 'personal_subscription'
      AND account_id_snapshot IS NOT NULL
      AND account_label_snapshot IS NOT NULL
      AND auth_epoch_snapshot IS NOT NULL
    )
    OR (
      auth_source = 'studio'
      AND funding_source = 'studio'
      AND account_id_snapshot IS NULL
      AND account_label_snapshot IS NULL
      AND auth_epoch_snapshot IS NULL
    )
  ),
  DROP COLUMN identity_detached_at;

ALTER TABLE video_comments DROP CONSTRAINT video_comments_author_detached_reason_check;
ALTER TABLE video_comments DROP COLUMN author_detached_reason;
ALTER TABLE element_comments DROP CONSTRAINT element_comments_author_detached_reason_check;
ALTER TABLE element_comments DROP COLUMN author_detached_reason;
ALTER TABLE agent_task_comments DROP CONSTRAINT agent_task_comments_author_detached_reason_check;
ALTER TABLE agent_task_comments DROP COLUMN author_detached_reason;
ALTER TABLE project_messages DROP CONSTRAINT project_messages_author_detached_reason_check;
ALTER TABLE project_messages DROP COLUMN author_detached_reason;

ALTER TABLE skill_bindings DROP CONSTRAINT skill_bindings_created_by_fkey;
ALTER TABLE skill_bindings
  ADD CONSTRAINT skill_bindings_created_by_fkey FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE skill_versions DROP CONSTRAINT skill_versions_created_by_fkey;
ALTER TABLE skill_versions
  ADD CONSTRAINT skill_versions_created_by_fkey FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE skills DROP CONSTRAINT skills_created_by_fkey;
ALTER TABLE skills
  ADD CONSTRAINT skills_created_by_fkey FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE site_publishes DROP CONSTRAINT site_publishes_created_by_fkey;
ALTER TABLE site_publishes
  ADD CONSTRAINT site_publishes_created_by_fkey FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE sites DROP CONSTRAINT sites_created_by_fkey;
ALTER TABLE sites
  ADD CONSTRAINT sites_created_by_fkey FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE;

DROP TRIGGER IF EXISTS trg_account_deletion_operations_updated_at ON account_deletion_operations;
DROP TABLE account_deletion_storage_reservations;
DROP TABLE account_deletion_operations;

CREATE OR REPLACE FUNCTION fence_project_workspace_rollout_mutation() RETURNS trigger AS $$
DECLARE
  scoped_project_id UUID;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.project_id IS DISTINCT FROM NEW.project_id THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'PROJECT_FILE_PROJECT_TRANSFER_FORBIDDEN';
  END IF;
  scoped_project_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.project_id ELSE NEW.project_id END;
  PERFORM id FROM projects WHERE id = scoped_project_id FOR KEY SHARE;
  IF EXISTS (
    SELECT 1
      FROM project_workspace_rollout_state
     WHERE project_id = scoped_project_id
       AND (
         state IN ('quiescing', 'quiesced', 'applying', 'failed')
         OR (
           state = 'enabled'
           AND current_setting('somic.workspace_sync_projection', true) IS DISTINCT FROM 'on'
         )
         OR (state = 'applied' AND origin <> 'native_project')
       )
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

COMMIT;
