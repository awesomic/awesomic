ALTER TABLE users ADD COLUMN IF NOT EXISTS security_claim_pending_at TIMESTAMPTZ;
