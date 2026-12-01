ALTER TABLE agent_messages
  ADD COLUMN IF NOT EXISTS sandbox_provider_admitted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sandbox_recovery_claimed_at TIMESTAMPTZ;
