CREATE TABLE IF NOT EXISTS runtime_signup_offers (
  code                   TEXT PRIMARY KEY,
  name                   TEXT NOT NULL,
  credit_cents           INTEGER NOT NULL CHECK (credit_cents > 0),
  currency               TEXT NOT NULL DEFAULT 'usd',
  active                 BOOLEAN NOT NULL DEFAULT true,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_runtime_signup_offers_updated_at ON runtime_signup_offers;

CREATE TRIGGER trg_runtime_signup_offers_updated_at BEFORE UPDATE ON runtime_signup_offers
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE IF NOT EXISTS user_runtime_signup_offers (
  id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  offer_code                  TEXT NOT NULL REFERENCES runtime_signup_offers(code) ON DELETE CASCADE,
  status                      TEXT NOT NULL DEFAULT 'available'
                              CHECK (status IN ('available', 'credited', 'used', 'expired')),
  source_path                 TEXT,
  stripe_customer_id          TEXT,
  stripe_credit_transaction_id TEXT,
  credit_cents                INTEGER NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
  credited_at                 TIMESTAMPTZ,
  runtime_server_id           UUID REFERENCES runtime_servers(id) ON DELETE SET NULL,
  used_at                     TIMESTAMPTZ,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, offer_code)
);

CREATE INDEX IF NOT EXISTS idx_user_runtime_signup_offers_status
  ON user_runtime_signup_offers(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_user_runtime_signup_offers_server
  ON user_runtime_signup_offers(runtime_server_id)
  WHERE runtime_server_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_user_runtime_signup_offers_stripe_credit_transaction
  ON user_runtime_signup_offers(stripe_credit_transaction_id)
  WHERE stripe_credit_transaction_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_user_runtime_signup_offers_updated_at ON user_runtime_signup_offers;

CREATE TRIGGER trg_user_runtime_signup_offers_updated_at BEFORE UPDATE ON user_runtime_signup_offers
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
