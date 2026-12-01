
CREATE TABLE IF NOT EXISTS marketplace_sign_in_heal_failures (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  marketplace_user_id BIGINT NOT NULL UNIQUE,
  marketplace_company_id BIGINT NULL,
  email TEXT NULL,
  reason TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS marketplace_sign_in_heal_failures_last_seen_idx
  ON marketplace_sign_in_heal_failures (last_seen_at DESC);
