CREATE TABLE IF NOT EXISTS subscription_plans (
  id                TEXT PRIMARY KEY,              -- 'basic', 'pro'
  name              TEXT NOT NULL,
  price_cents       INTEGER NOT NULL,              -- monthly price in USD cents
  generation_limit  INTEGER NOT NULL,              -- monthly generation (run) limit
  features          JSONB DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id                 TEXT NOT NULL REFERENCES subscription_plans(id),
  stripe_customer_id      TEXT,
  stripe_subscription_id  TEXT UNIQUE,
  status                  TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'past_due', 'canceled', 'trialing', 'incomplete')),
  current_period_start    TIMESTAMPTZ,
  current_period_end      TIMESTAMPTZ,
  cancel_at_period_end    BOOLEAN DEFAULT false,
  created_at              TIMESTAMPTZ DEFAULT now(),
  updated_at              TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions(user_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_stripe ON subscriptions(stripe_subscription_id) WHERE stripe_subscription_id IS NOT NULL;

ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT;
