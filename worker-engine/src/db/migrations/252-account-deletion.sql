
ALTER TABLE sessions
  ADD COLUMN impersonated_by_user_id UUID REFERENCES users(id) ON DELETE CASCADE;

CREATE TABLE account_deletion_operations (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id               UUID REFERENCES users(id) ON DELETE SET NULL,
  state                 TEXT NOT NULL DEFAULT 'preview'
                        CHECK (state IN ('preview', 'admitted', 'running', 'verifying', 'complete')),
  preview_inventory     JSONB,
  inventory_fingerprint TEXT CHECK (inventory_fingerprint IS NULL OR inventory_fingerprint ~ '^[a-f0-9]{64}$'),
  preview_expires_at    TIMESTAMPTZ,
  receipt_hash          TEXT NOT NULL UNIQUE CHECK (receipt_hash ~ '^[a-f0-9]{64}$'),
  receipt_expires_at    TIMESTAMPTZ NOT NULL,
  effect_manifest       JSONB,
  cleanup_checkpoint    TEXT NOT NULL DEFAULT 'preview'
                        CHECK (cleanup_checkpoint ~ '^[a-z][a-z0-9_]{0,63}$'),
  cleanup_attempts      INTEGER NOT NULL DEFAULT 0 CHECK (cleanup_attempts >= 0),
  next_attempt_at       TIMESTAMPTZ,
  lease_token           UUID,
  lease_expires_at      TIMESTAMPTZ,
  last_error_code       TEXT CHECK (last_error_code IS NULL OR last_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  admitted_at           TIMESTAMPTZ,
  access_revoked_at     TIMESTAMPTZ,
  completed_at          TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT account_deletion_operations_json_check CHECK (
    (preview_inventory IS NULL OR jsonb_typeof(preview_inventory) = 'object')
    AND (effect_manifest IS NULL OR jsonb_typeof(effect_manifest) = 'object')
  ),
  CONSTRAINT account_deletion_operations_lease_check CHECK (
    (lease_token IS NULL) = (lease_expires_at IS NULL)
  ),
  CONSTRAINT account_deletion_operations_lifecycle_check CHECK (
    (
      state = 'preview'
      AND user_id IS NOT NULL
      AND preview_inventory IS NOT NULL
      AND inventory_fingerprint IS NOT NULL
      AND preview_expires_at IS NOT NULL
      AND effect_manifest IS NOT NULL
      AND admitted_at IS NULL
      AND access_revoked_at IS NULL
      AND completed_at IS NULL
      AND next_attempt_at IS NULL
    )
    OR (
      state IN ('admitted', 'running', 'verifying')
      AND user_id IS NOT NULL
      AND preview_inventory IS NOT NULL
      AND inventory_fingerprint IS NOT NULL
      AND preview_expires_at IS NOT NULL
      AND effect_manifest IS NOT NULL
      AND admitted_at IS NOT NULL
      AND access_revoked_at IS NOT NULL
      AND completed_at IS NULL
      AND next_attempt_at IS NOT NULL
    )
    OR (
      state = 'complete'
      AND user_id IS NULL
      AND preview_inventory IS NULL
      AND inventory_fingerprint IS NULL
      AND preview_expires_at IS NULL
      AND effect_manifest IS NULL
      AND admitted_at IS NOT NULL
      AND access_revoked_at IS NOT NULL
      AND completed_at IS NOT NULL
      AND next_attempt_at IS NULL
      AND lease_token IS NULL
      AND lease_expires_at IS NULL
      AND last_error_code IS NULL
    )
  )
);

CREATE UNIQUE INDEX account_deletion_operations_active_user_unique
  ON account_deletion_operations(user_id)
  WHERE user_id IS NOT NULL AND state <> 'complete';

CREATE INDEX account_deletion_operations_claim_idx
  ON account_deletion_operations(next_attempt_at, created_at, id)
  WHERE state IN ('admitted', 'running', 'verifying');

CREATE TABLE account_deletion_storage_reservations (
  operation_id UUID NOT NULL REFERENCES account_deletion_operations(id) ON DELETE CASCADE,
  storage_path TEXT NOT NULL CHECK (storage_path <> ''),
  reserved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (operation_id, storage_path)
);

CREATE INDEX idx_projects_created_by
  ON projects(created_by)
  WHERE created_by IS NOT NULL;

CREATE INDEX idx_video_projects_created_by
  ON video_projects(created_by)
  WHERE created_by IS NOT NULL;

CREATE INDEX idx_forum_posts_created_by
  ON forum_posts(created_by)
  WHERE created_by IS NOT NULL;

CREATE INDEX idx_forum_comments_created_by
  ON forum_comments(created_by)
  WHERE created_by IS NOT NULL;

CREATE INDEX idx_gallery_added_by
  ON gallery_items(added_by)
  WHERE added_by IS NOT NULL;

CREATE INDEX idx_video_comments_author_id
  ON video_comments(author_id)
  WHERE author_id IS NOT NULL;

CREATE INDEX idx_provider_auth_selections_actor_user_id_snapshot
  ON provider_auth_selections(actor_user_id_snapshot)
  WHERE actor_user_id_snapshot IS NOT NULL;

CREATE TRIGGER trg_account_deletion_operations_updated_at
  BEFORE UPDATE ON account_deletion_operations
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE OR REPLACE FUNCTION fence_project_workspace_rollout_mutation() RETURNS trigger AS $$
DECLARE
  scoped_project_id UUID;
BEGIN
  IF TG_OP = 'UPDATE'
     AND TG_TABLE_NAME = 'project_files'
     AND (to_jsonb(OLD)->>'uploaded_by') IS NOT NULL
     AND (to_jsonb(NEW)->>'uploaded_by') IS NULL
     AND (to_jsonb(OLD) - 'uploaded_by') IS NOT DISTINCT FROM (to_jsonb(NEW) - 'uploaded_by') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.project_id IS DISTINCT FROM NEW.project_id THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'PROJECT_FILE_PROJECT_TRANSFER_FORBIDDEN';
  END IF;
  scoped_project_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.project_id ELSE NEW.project_id END;
  PERFORM id FROM projects WHERE id = scoped_project_id FOR KEY SHARE;
  IF TG_OP = 'DELETE' AND NOT FOUND THEN
    RETURN OLD;
  END IF;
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

ALTER TABLE sites DROP CONSTRAINT sites_created_by_fkey;
ALTER TABLE sites
  ADD CONSTRAINT sites_created_by_fkey FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE site_publishes DROP CONSTRAINT site_publishes_created_by_fkey;
ALTER TABLE site_publishes
  ADD CONSTRAINT site_publishes_created_by_fkey FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE skills DROP CONSTRAINT skills_created_by_fkey;
ALTER TABLE skills
  ADD CONSTRAINT skills_created_by_fkey FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE skill_versions DROP CONSTRAINT skill_versions_created_by_fkey;
ALTER TABLE skill_versions
  ADD CONSTRAINT skill_versions_created_by_fkey FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE skill_bindings DROP CONSTRAINT skill_bindings_created_by_fkey;
ALTER TABLE skill_bindings
  ADD CONSTRAINT skill_bindings_created_by_fkey FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE project_messages
  ADD COLUMN author_detached_reason TEXT,
  ADD CONSTRAINT project_messages_author_detached_reason_check CHECK (
    author_detached_reason IS NULL
    OR (author_detached_reason = 'account_deleted' AND author_id IS NULL)
  );

ALTER TABLE agent_task_comments
  ADD COLUMN author_detached_reason TEXT,
  ADD CONSTRAINT agent_task_comments_author_detached_reason_check CHECK (
    author_detached_reason IS NULL
    OR (
      author_detached_reason = 'account_deleted'
      AND author_id IS NULL
      AND author = 'Former teammate'
    )
  );

ALTER TABLE element_comments
  ADD COLUMN author_detached_reason TEXT,
  ADD CONSTRAINT element_comments_author_detached_reason_check CHECK (
    author_detached_reason IS NULL
    OR (author_detached_reason = 'account_deleted' AND author = 'Former teammate')
  );

ALTER TABLE video_comments
  ADD COLUMN author_detached_reason TEXT,
  ADD CONSTRAINT video_comments_author_detached_reason_check CHECK (
    author_detached_reason IS NULL
    OR (
      author_detached_reason = 'account_deleted'
      AND author_id IS NULL
      AND author_name = 'Former teammate'
    )
  );

ALTER TABLE agent_messages
  ADD CONSTRAINT agent_messages_detached_author_check CHECK (
    content->'author' IS NULL
    OR content->'author'->>'detached' IS DISTINCT FROM 'true'
    OR content->'author' = '{"detached":true}'::jsonb
  ) NOT VALID;

ALTER TABLE provider_auth_selections
  ADD COLUMN identity_detached_at TIMESTAMPTZ,
  ALTER COLUMN actor_user_id_snapshot DROP NOT NULL,
  DROP CONSTRAINT provider_auth_selections_source_snapshot_check,
  ADD CONSTRAINT provider_auth_selections_source_snapshot_check CHECK (
    (
      identity_detached_at IS NOT NULL
      AND actor_user_id_snapshot IS NULL
      AND account_id_snapshot IS NULL
      AND account_label_snapshot IS NULL
      AND auth_epoch_snapshot IS NULL
    )
    OR (
      identity_detached_at IS NULL
      AND actor_user_id_snapshot IS NOT NULL
      AND (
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
      )
    )
  );

ALTER TABLE project_workspace_rollout_state
  DROP CONSTRAINT project_workspace_rollout_state_last_actor_kind_check,
  DROP CONSTRAINT project_workspace_rollout_state_actor_check,
  ADD CONSTRAINT project_workspace_rollout_state_last_actor_kind_check
    CHECK (last_actor_kind IN ('user', 'system', 'detached')),
  ADD CONSTRAINT project_workspace_rollout_state_actor_check CHECK (
    (last_actor_kind = 'user' AND last_actor_user_id IS NOT NULL)
    OR (last_actor_kind IN ('system', 'detached') AND last_actor_user_id IS NULL)
  );

ALTER TABLE project_workspace_rollout_events
  DROP CONSTRAINT project_workspace_rollout_events_actor_kind_check,
  DROP CONSTRAINT project_workspace_rollout_events_actor_check,
  ADD CONSTRAINT project_workspace_rollout_events_actor_kind_check
    CHECK (actor_kind IN ('user', 'system', 'detached')),
  ADD CONSTRAINT project_workspace_rollout_events_actor_check CHECK (
    (actor_kind = 'user' AND actor_user_id IS NOT NULL)
    OR (actor_kind IN ('system', 'detached') AND actor_user_id IS NULL)
  );

ALTER TABLE project_workspace_rollout_plans
  DROP CONSTRAINT project_workspace_rollout_plans_actor_kind_check,
  DROP CONSTRAINT project_workspace_rollout_plans_check,
  ADD CONSTRAINT project_workspace_rollout_plans_actor_kind_check
    CHECK (actor_kind IN ('user', 'system', 'detached')),
  ADD CONSTRAINT project_workspace_rollout_plans_check CHECK (
    (actor_kind = 'user' AND actor_user_id IS NOT NULL)
    OR (actor_kind IN ('system', 'detached') AND actor_user_id IS NULL)
  );

ALTER TABLE project_workspace_repair_operations
  DROP CONSTRAINT project_workspace_repair_operations_actor_kind_check,
  DROP CONSTRAINT project_workspace_repair_operations_check,
  ADD CONSTRAINT project_workspace_repair_operations_actor_kind_check
    CHECK (actor_kind IN ('user', 'system', 'detached')),
  ADD CONSTRAINT project_workspace_repair_operations_check CHECK (
    (actor_kind = 'user' AND actor_user_id IS NOT NULL)
    OR (actor_kind IN ('system', 'detached') AND actor_user_id IS NULL)
  );
