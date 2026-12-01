
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS agent_model_toggles JSONB NOT NULL
  DEFAULT '{"providers":{},"models":{}}'::jsonb;

CREATE TABLE IF NOT EXISTS provider_subscription_accounts (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id               UUID NOT NULL,
  provider              TEXT NOT NULL,
  label                 TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'ready',
  position              INTEGER NOT NULL,
  auth_epoch            UUID NOT NULL DEFAULT gen_random_uuid(),
  credential_version    BIGINT NOT NULL DEFAULT 1,
  encrypted_credentials TEXT,
  risk_ack_version      INTEGER NOT NULL DEFAULT 0,
  last_error_code       TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at          TIMESTAMPTZ,
  revoked_at            TIMESTAMPTZ
);

ALTER TABLE provider_subscription_accounts
  ADD COLUMN IF NOT EXISTS cleanup_recovery_error_code TEXT;

ALTER TABLE provider_subscription_accounts
  DROP CONSTRAINT IF EXISTS provider_subscription_accounts_user_id_fkey,
  DROP CONSTRAINT IF EXISTS provider_subscription_accounts_provider_check,
  DROP CONSTRAINT IF EXISTS provider_subscription_accounts_label_check,
  DROP CONSTRAINT IF EXISTS provider_subscription_accounts_status_check,
  DROP CONSTRAINT IF EXISTS provider_subscription_accounts_position_check,
  DROP CONSTRAINT IF EXISTS provider_subscription_accounts_credential_version_check,
  DROP CONSTRAINT IF EXISTS provider_subscription_accounts_risk_ack_version_check,
  DROP CONSTRAINT IF EXISTS provider_subscription_accounts_last_error_code_check,
  DROP CONSTRAINT IF EXISTS provider_subscription_accounts_credential_state_check,
  DROP CONSTRAINT IF EXISTS provider_subscription_accounts_cleanup_recovery_error_check,
  ADD CONSTRAINT provider_subscription_accounts_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  ADD CONSTRAINT provider_subscription_accounts_provider_check
    CHECK (provider IN ('claude', 'codex')),
  ADD CONSTRAINT provider_subscription_accounts_label_check
    CHECK (char_length(label) BETWEEN 1 AND 80),
  ADD CONSTRAINT provider_subscription_accounts_status_check
    CHECK (status IN ('ready', 'attention', 'disabled', 'revoked')),
  ADD CONSTRAINT provider_subscription_accounts_position_check
    CHECK (position >= 0),
  ADD CONSTRAINT provider_subscription_accounts_credential_version_check
    CHECK (credential_version > 0),
  ADD CONSTRAINT provider_subscription_accounts_risk_ack_version_check
    CHECK (risk_ack_version >= 0),
  ADD CONSTRAINT provider_subscription_accounts_last_error_code_check
    CHECK (last_error_code IS NULL OR char_length(last_error_code) BETWEEN 1 AND 64),
  ADD CONSTRAINT provider_subscription_accounts_credential_state_check
    CHECK (
      (status = 'revoked' AND encrypted_credentials IS NULL)
      OR
      (status <> 'revoked' AND encrypted_credentials IS NOT NULL AND risk_ack_version > 0)
    ),
  ADD CONSTRAINT provider_subscription_accounts_cleanup_recovery_error_check
    CHECK (
      cleanup_recovery_error_code IS NULL
      OR cleanup_recovery_error_code IN (
        'feature_disabled',
        'provider_disabled',
        'risk_ack_required',
        'auth_expired',
        'provider_limit',
        'account_in_use',
        'decrypt_failed',
        'disconnected_mid_turn',
        'selection_stale',
        'materialize_failed',
        'connect_validation_failed',
        'device_flow_expired',
        'device_flow_cancelled',
        'device_flow_unavailable'
      )
    );

DROP INDEX IF EXISTS provider_subscription_accounts_owner_order_idx;
CREATE INDEX provider_subscription_accounts_owner_order_idx
  ON provider_subscription_accounts (user_id, provider, position, id);

DROP INDEX IF EXISTS provider_subscription_accounts_owner_status_idx;
CREATE INDEX provider_subscription_accounts_owner_status_idx
  ON provider_subscription_accounts (user_id, provider, status);

DROP TRIGGER IF EXISTS trg_provider_subscription_accounts_updated_at
  ON provider_subscription_accounts;
CREATE TRIGGER trg_provider_subscription_accounts_updated_at
  BEFORE UPDATE ON provider_subscription_accounts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE IF NOT EXISTS provider_auth_selections (
  id                                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_session_id                  UUID NOT NULL,
  message_id                        UUID NOT NULL,
  provider                          TEXT NOT NULL,
  auth_source                       TEXT NOT NULL,
  actor_user_id_snapshot            UUID NOT NULL,
  account_id_snapshot               UUID,
  account_label_snapshot            TEXT,
  auth_epoch_snapshot               UUID,
  funding_source                    TEXT NOT NULL,
  created_at                        TIMESTAMPTZ NOT NULL DEFAULT now(),
  selection_reason                  TEXT,
  materialization_generation        UUID,
  materialization_started_at        TIMESTAMPTZ,
  materialization_expires_at        TIMESTAMPTZ,
  cleanup_verified_at               TIMESTAMPTZ,
  materialization_runtime_kind      TEXT,
  materialization_runtime_server_id TEXT,
  materialization_sandbox_name      TEXT
);

ALTER TABLE provider_auth_selections
  ADD COLUMN IF NOT EXISTS selection_reason TEXT,
  ADD COLUMN IF NOT EXISTS materialization_generation UUID,
  ADD COLUMN IF NOT EXISTS materialization_started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS materialization_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cleanup_verified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS materialization_runtime_kind TEXT,
  ADD COLUMN IF NOT EXISTS materialization_runtime_server_id TEXT,
  ADD COLUMN IF NOT EXISTS materialization_sandbox_name TEXT;

UPDATE provider_auth_selections
   SET selection_reason = 'legacy_studio'
 WHERE auth_source = 'studio'
   AND selection_reason IS NULL;

ALTER TABLE provider_auth_selections
  DROP CONSTRAINT IF EXISTS provider_auth_selections_agent_session_id_fkey,
  DROP CONSTRAINT IF EXISTS provider_auth_selections_provider_check,
  DROP CONSTRAINT IF EXISTS provider_auth_selections_auth_source_check,
  DROP CONSTRAINT IF EXISTS provider_auth_selections_account_label_snapshot_check,
  DROP CONSTRAINT IF EXISTS provider_auth_selections_funding_source_check,
  DROP CONSTRAINT IF EXISTS provider_auth_selections_session_message_unique,
  DROP CONSTRAINT IF EXISTS provider_auth_selections_source_snapshot_check,
  DROP CONSTRAINT IF EXISTS provider_auth_selections_reason_check,
  DROP CONSTRAINT IF EXISTS provider_auth_selections_materialization_runtime_kind_check,
  DROP CONSTRAINT IF EXISTS provider_auth_selections_materialization_lifecycle_check,
  ADD CONSTRAINT provider_auth_selections_agent_session_id_fkey
    FOREIGN KEY (agent_session_id) REFERENCES agent_sessions(id) ON DELETE CASCADE,
  ADD CONSTRAINT provider_auth_selections_provider_check
    CHECK (provider IN ('claude', 'codex')),
  ADD CONSTRAINT provider_auth_selections_auth_source_check
    CHECK (auth_source IN ('user_subscription', 'studio')),
  ADD CONSTRAINT provider_auth_selections_account_label_snapshot_check
    CHECK (
      account_label_snapshot IS NULL
      OR char_length(account_label_snapshot) BETWEEN 1 AND 80
    ),
  ADD CONSTRAINT provider_auth_selections_funding_source_check
    CHECK (funding_source IN ('personal_subscription', 'studio')),
  ADD CONSTRAINT provider_auth_selections_session_message_unique
    UNIQUE (agent_session_id, message_id),
  ADD CONSTRAINT provider_auth_selections_source_snapshot_check
    CHECK (
      (
        auth_source = 'user_subscription'
        AND funding_source = 'personal_subscription'
        AND account_id_snapshot IS NOT NULL
        AND account_label_snapshot IS NOT NULL
        AND auth_epoch_snapshot IS NOT NULL
      )
      OR
      (
        auth_source = 'studio'
        AND funding_source = 'studio'
        AND account_id_snapshot IS NULL
        AND account_label_snapshot IS NULL
        AND auth_epoch_snapshot IS NULL
      )
    ),
  ADD CONSTRAINT provider_auth_selections_reason_check
    CHECK (
      (
        auth_source = 'user_subscription'
        AND selection_reason IS NULL
      )
      OR
      (
        auth_source = 'studio'
        AND selection_reason IS NOT NULL
        AND selection_reason IN (
          'legacy_studio',
          'explicit_studio_retry',
          'personal_auth_ineligible',
          'provider_disabled',
          'model_disabled',
          'risk_ack_required',
          'no_eligible_account',
          'auth_expired',
          'provider_limit',
          'account_in_use',
          'decrypt_failed',
          'cleanup_failed',
          'disconnected_mid_turn',
          'selection_stale',
          'materialize_failed'
        )
      )
    ),
  ADD CONSTRAINT provider_auth_selections_materialization_runtime_kind_check
    CHECK (
      materialization_runtime_kind IS NULL
      OR materialization_runtime_kind IN ('host', 'vercel', 'digitalocean')
    ),
  ADD CONSTRAINT provider_auth_selections_materialization_lifecycle_check
    CHECK (
      (
        materialization_generation IS NULL
        AND materialization_started_at IS NULL
        AND materialization_expires_at IS NULL
        AND cleanup_verified_at IS NULL
        AND materialization_runtime_kind IS NULL
        AND materialization_runtime_server_id IS NULL
        AND materialization_sandbox_name IS NULL
      )
      OR
      (
        auth_source = 'user_subscription'
        AND materialization_generation IS NOT NULL
        AND materialization_started_at IS NOT NULL
        AND materialization_expires_at IS NOT NULL
        AND materialization_expires_at > materialization_started_at
        AND materialization_runtime_kind IS NOT NULL
        AND (
          cleanup_verified_at IS NULL
          OR cleanup_verified_at >= materialization_started_at
        )
      )
    );

DROP INDEX IF EXISTS provider_auth_selections_session_created_idx;
CREATE INDEX provider_auth_selections_session_created_idx
  ON provider_auth_selections (agent_session_id, created_at);

DROP INDEX IF EXISTS provider_auth_selections_unverified_account_idx;
CREATE INDEX provider_auth_selections_unverified_account_idx
  ON provider_auth_selections (account_id_snapshot, materialization_expires_at)
  WHERE materialization_started_at IS NOT NULL AND cleanup_verified_at IS NULL;

ALTER TABLE usage_records
  ADD COLUMN IF NOT EXISTS provider_auth_selection_id UUID,
  ADD COLUMN IF NOT EXISTS auth_source TEXT NOT NULL DEFAULT 'studio',
  ADD COLUMN IF NOT EXISTS funding_source TEXT NOT NULL DEFAULT 'studio',
  ADD COLUMN IF NOT EXISTS studio_billable_cost_usd NUMERIC(12, 6)
    GENERATED ALWAYS AS (
      CASE
        WHEN funding_source = 'personal_subscription' THEN 0::numeric
        ELSE cost_usd
      END
    ) STORED;

ALTER TABLE usage_records
  DROP CONSTRAINT IF EXISTS usage_records_provider_auth_selection_id_fkey,
  DROP CONSTRAINT IF EXISTS usage_records_auth_source_check,
  DROP CONSTRAINT IF EXISTS usage_records_funding_source_check,
  DROP CONSTRAINT IF EXISTS usage_records_personal_funding_check,
  ADD CONSTRAINT usage_records_provider_auth_selection_id_fkey
    FOREIGN KEY (provider_auth_selection_id)
    REFERENCES provider_auth_selections(id) ON DELETE CASCADE,
  ADD CONSTRAINT usage_records_auth_source_check
    CHECK (auth_source IN ('user_subscription', 'studio')),
  ADD CONSTRAINT usage_records_funding_source_check
    CHECK (funding_source IN ('personal_subscription', 'studio')),
  ADD CONSTRAINT usage_records_personal_funding_check
    CHECK (
      (
        auth_source = 'user_subscription'
        AND funding_source = 'personal_subscription'
        AND type = 'token'
        AND provider_auth_selection_id IS NOT NULL
      )
      OR
      (
        auth_source = 'studio'
        AND funding_source = 'studio'
      )
    );

DROP INDEX IF EXISTS usage_records_provider_auth_selection_idx;
CREATE INDEX usage_records_provider_auth_selection_idx
  ON usage_records (provider_auth_selection_id)
  WHERE provider_auth_selection_id IS NOT NULL;

DO $$
DECLARE
  cascade_count INTEGER;
  generated_kind "char";
BEGIN
  SELECT count(*)
    INTO cascade_count
    FROM pg_constraint
   WHERE connamespace = current_schema()::regnamespace
     AND conname IN (
       'provider_subscription_accounts_user_id_fkey',
       'provider_auth_selections_agent_session_id_fkey',
       'usage_records_provider_auth_selection_id_fkey'
     )
     AND contype = 'f'
     AND confdeltype = 'c';

  IF cascade_count <> 3 THEN
    RAISE EXCEPTION 'provider subscription schema requires three ON DELETE CASCADE foreign keys';
  END IF;

  SELECT attgenerated
    INTO generated_kind
    FROM pg_attribute
   WHERE attrelid = 'usage_records'::regclass
     AND attname = 'studio_billable_cost_usd'
     AND NOT attisdropped;

  IF generated_kind IS DISTINCT FROM 's'::"char" THEN
    RAISE EXCEPTION 'usage_records.studio_billable_cost_usd must be a stored generated column';
  END IF;
END;
$$;
