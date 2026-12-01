DO $$
DECLARE
  has_legacy_provider_history BOOLEAN := FALSE;
BEGIN
  IF to_regclass('_migrations') IS NOT NULL THEN
    EXECUTE
      'SELECT EXISTS (
         SELECT 1
           FROM _migrations
          WHERE name = ANY ($1)
       )'
      INTO has_legacy_provider_history
      USING ARRAY[
        '177-users-agent-model-toggles.sql',
        '178-provider-subscription-accounts.sql',
        '179-provider-auth-selections.sql',
        '181-usage-provider-funding.sql',
        '182-provider-auth-selection-reason.sql',
        '183-provider-subscription-cleanup-outcome.sql',
        '184-provider-auth-materialization-lifecycle.sql',
        '181-provider-subscription-schema.sql'
      ]::TEXT[];
  END IF;

  IF has_legacy_provider_history THEN
    RAISE EXCEPTION
      'Migration 182 rollback refused: legacy provider-subscription migration history owns this schema';
  END IF;
END
$$;

DROP INDEX IF EXISTS usage_records_provider_auth_selection_idx;

ALTER TABLE usage_records
  DROP CONSTRAINT IF EXISTS usage_records_personal_funding_check,
  DROP CONSTRAINT IF EXISTS usage_records_funding_source_check,
  DROP CONSTRAINT IF EXISTS usage_records_auth_source_check,
  DROP CONSTRAINT IF EXISTS usage_records_provider_auth_selection_id_fkey,
  DROP COLUMN IF EXISTS studio_billable_cost_usd,
  DROP COLUMN IF EXISTS funding_source,
  DROP COLUMN IF EXISTS auth_source,
  DROP COLUMN IF EXISTS provider_auth_selection_id;

DROP TABLE IF EXISTS provider_auth_selections;
DROP TABLE IF EXISTS provider_subscription_accounts;

ALTER TABLE users
  DROP COLUMN IF EXISTS agent_model_toggles;
