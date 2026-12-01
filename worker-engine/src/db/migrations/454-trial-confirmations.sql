CREATE TABLE IF NOT EXISTS talent_trial_used_confirmations (
  token_hash TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL
);

ALTER TABLE talent_trial_used_confirmations ADD COLUMN IF NOT EXISTS claim_id TEXT NOT NULL DEFAULT '';
ALTER TABLE talent_trial_used_confirmations ADD COLUMN IF NOT EXISTS claimed_until TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE talent_trial_used_confirmations ADD COLUMN IF NOT EXISTS result JSONB;
UPDATE talent_trial_used_confirmations SET result = jsonb_build_object('state', result->'state', 'attempt', result->'attempt') WHERE result IS NOT NULL AND (result ? 'client_secret' OR result ? 'url' OR result ? 'confirmation');

CREATE INDEX IF NOT EXISTS talent_trial_used_confirmations_expiry_idx
  ON talent_trial_used_confirmations (expires_at);
