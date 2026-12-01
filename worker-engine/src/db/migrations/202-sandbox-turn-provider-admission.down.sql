ALTER TABLE agent_messages
  DROP COLUMN IF EXISTS sandbox_provider_admitted_at,
  DROP COLUMN IF EXISTS sandbox_recovery_claimed_at;
