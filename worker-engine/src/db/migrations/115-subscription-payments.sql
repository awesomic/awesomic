
CREATE TABLE IF NOT EXISTS subscription_payments (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 UUID REFERENCES users(id) ON DELETE CASCADE,
  stripe_customer_id      TEXT,
  stripe_subscription_id  TEXT,
  stripe_invoice_id       TEXT UNIQUE,
  amount_paid_usd         NUMERIC(10, 2) NOT NULL CHECK (amount_paid_usd >= 0),
  currency                TEXT NOT NULL DEFAULT 'usd',
  livemode                BOOLEAN NOT NULL DEFAULT true,
  status                  TEXT NOT NULL DEFAULT 'paid',
  period_start            TIMESTAMPTZ,
  period_end              TIMESTAMPTZ,
  paid_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_subscription_payments_user_paid
  ON subscription_payments(user_id, paid_at DESC);
