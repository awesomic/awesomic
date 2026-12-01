DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM provider_subscription_accounts WHERE connection_kind = 'custom_proxy')
     OR EXISTS (SELECT 1 FROM provider_auth_selections WHERE auth_source = 'custom_proxy')
     OR EXISTS (SELECT 1 FROM usage_records WHERE auth_source = 'custom_proxy') THEN
    RAISE EXCEPTION 'Cannot roll back migration 256 while custom proxy connections exist';
  END IF;
END $$;

ALTER TABLE usage_records
  DROP CONSTRAINT usage_records_auth_source_check,
  DROP CONSTRAINT usage_records_personal_funding_check,
  ADD CONSTRAINT usage_records_auth_source_check
    CHECK (auth_source IN ('user_subscription', 'studio')),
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

ALTER TABLE provider_auth_selections
  DROP CONSTRAINT provider_auth_selections_auth_source_check,
  DROP CONSTRAINT provider_auth_selections_source_snapshot_check,
  DROP CONSTRAINT provider_auth_selections_reason_check,
  DROP CONSTRAINT provider_auth_selections_materialization_lifecycle_check,
  ADD CONSTRAINT provider_auth_selections_auth_source_check
    CHECK (auth_source IN ('user_subscription', 'studio')),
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

ALTER TABLE provider_subscription_accounts
  DROP CONSTRAINT provider_subscription_accounts_proxy_base_url_check,
  DROP CONSTRAINT provider_subscription_accounts_connection_kind_check,
  DROP COLUMN proxy_base_url,
  DROP COLUMN connection_kind;
