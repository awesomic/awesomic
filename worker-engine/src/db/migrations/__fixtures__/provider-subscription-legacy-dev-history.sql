-- Exact schema result of the legacy provider migration train 177-184.
-- This fixture intentionally excludes the current provider-subscription migration so its
-- compatibility behavior is tested against deployed dev history.

ALTER TABLE users
  ADD COLUMN agent_model_toggles JSONB NOT NULL
  DEFAULT '{"providers":{},"models":{}}'::jsonb;

CREATE TABLE provider_subscription_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
  label TEXT NOT NULL CHECK (char_length(label) BETWEEN 1 AND 80),
  status TEXT NOT NULL DEFAULT 'ready'
    CHECK (status IN ('ready', 'attention', 'disabled', 'revoked')),
  position INTEGER NOT NULL CHECK (position >= 0),
  auth_epoch UUID NOT NULL DEFAULT gen_random_uuid(),
  credential_version BIGINT NOT NULL DEFAULT 1 CHECK (credential_version > 0),
  encrypted_credentials TEXT,
  risk_ack_version INTEGER NOT NULL DEFAULT 0 CHECK (risk_ack_version >= 0),
  last_error_code TEXT
    CHECK (last_error_code IS NULL OR char_length(last_error_code) BETWEEN 1 AND 64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  CONSTRAINT provider_subscription_accounts_credential_state_check
    CHECK (
      (status = 'revoked' AND encrypted_credentials IS NULL)
      OR
      (status <> 'revoked' AND encrypted_credentials IS NOT NULL AND risk_ack_version > 0)
    )
);

CREATE INDEX provider_subscription_accounts_owner_order_idx
  ON provider_subscription_accounts (user_id, provider, position, id);
CREATE INDEX provider_subscription_accounts_owner_status_idx
  ON provider_subscription_accounts (user_id, provider, status);
CREATE TRIGGER trg_provider_subscription_accounts_updated_at
  BEFORE UPDATE ON provider_subscription_accounts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE provider_auth_selections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_session_id UUID NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  message_id UUID NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
  auth_source TEXT NOT NULL CHECK (auth_source IN ('user_subscription', 'studio')),
  actor_user_id_snapshot UUID NOT NULL,
  account_id_snapshot UUID,
  account_label_snapshot TEXT
    CHECK (account_label_snapshot IS NULL OR char_length(account_label_snapshot) BETWEEN 1 AND 80),
  auth_epoch_snapshot UUID,
  funding_source TEXT NOT NULL CHECK (funding_source IN ('personal_subscription', 'studio')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  selection_reason TEXT,
  materialization_generation UUID,
  materialization_started_at TIMESTAMPTZ,
  materialization_expires_at TIMESTAMPTZ,
  cleanup_verified_at TIMESTAMPTZ,
  materialization_runtime_kind TEXT,
  materialization_runtime_server_id TEXT,
  materialization_sandbox_name TEXT,
  CONSTRAINT provider_auth_selections_session_message_unique
    UNIQUE (agent_session_id, message_id),
  CONSTRAINT provider_auth_selections_source_snapshot_check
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
  CONSTRAINT provider_auth_selections_reason_check
    CHECK (
      (auth_source = 'user_subscription' AND selection_reason IS NULL)
      OR
      (
        auth_source = 'studio'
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
  CONSTRAINT provider_auth_selections_materialization_runtime_kind_check
    CHECK (
      materialization_runtime_kind IS NULL
      OR materialization_runtime_kind IN ('host', 'vercel', 'digitalocean')
    ),
  CONSTRAINT provider_auth_selections_materialization_lifecycle_check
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
        AND (cleanup_verified_at IS NULL OR cleanup_verified_at >= materialization_started_at)
      )
    )
);

CREATE INDEX provider_auth_selections_session_created_idx
  ON provider_auth_selections (agent_session_id, created_at);
CREATE INDEX provider_auth_selections_unverified_account_idx
  ON provider_auth_selections (account_id_snapshot, materialization_expires_at)
  WHERE materialization_started_at IS NOT NULL AND cleanup_verified_at IS NULL;

ALTER TABLE provider_subscription_accounts
  ADD COLUMN cleanup_recovery_error_code TEXT,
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

ALTER TABLE usage_records
  ADD COLUMN provider_auth_selection_id UUID
    REFERENCES provider_auth_selections(id) ON DELETE CASCADE,
  ADD COLUMN auth_source TEXT NOT NULL DEFAULT 'studio'
    CHECK (auth_source IN ('user_subscription', 'studio')),
  ADD COLUMN funding_source TEXT NOT NULL DEFAULT 'studio'
    CHECK (funding_source IN ('personal_subscription', 'studio')),
  ADD COLUMN studio_billable_cost_usd NUMERIC(12, 6)
    GENERATED ALWAYS AS (
      CASE
        WHEN funding_source = 'personal_subscription' THEN 0::numeric
        ELSE cost_usd
      END
    ) STORED,
  ADD CONSTRAINT usage_records_personal_funding_check
    CHECK (
      (
        auth_source = 'user_subscription'
        AND funding_source = 'personal_subscription'
        AND type = 'token'
        AND provider_auth_selection_id IS NOT NULL
      )
      OR
      (auth_source = 'studio' AND funding_source = 'studio')
    );

CREATE INDEX usage_records_provider_auth_selection_idx
  ON usage_records (provider_auth_selection_id)
  WHERE provider_auth_selection_id IS NOT NULL;
