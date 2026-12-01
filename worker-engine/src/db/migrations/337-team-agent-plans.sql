ALTER TABLE teams
  ADD COLUMN IF NOT EXISTS plan_per_member BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS team_agent_subscriptions (
  team_id                 UUID PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  pizdata_subscription_id TEXT UNIQUE,
  status                  TEXT NOT NULL
                            CHECK (status IN ('none', 'incomplete', 'active', 'past_due', 'canceling', 'canceled')),
  paying_owner_user_id    UUID REFERENCES users(id) ON DELETE SET NULL,
  current_period_start    TIMESTAMPTZ,
  current_period_end      TIMESTAMPTZ,
  past_due_since          TIMESTAMPTZ,
  cancel_at_period_end    BOOLEAN NOT NULL DEFAULT FALSE,
  synced_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS team_agent_subscription_lines (
  team_id           UUID NOT NULL REFERENCES team_agent_subscriptions(team_id) ON DELETE CASCADE,
  tier              TEXT NOT NULL
                      CHECK (tier IN ('light', 'starter', 'pro', 'studio', 'basic')),
  quantity          INTEGER NOT NULL CHECK (quantity >= 0),
  unit_amount_cents INTEGER NOT NULL CHECK (unit_amount_cents >= 0),
  PRIMARY KEY (team_id, tier)
);

CREATE TABLE IF NOT EXISTS team_member_plans (
  team_id              UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id              UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tier                 TEXT NOT NULL
                         CHECK (tier IN ('free', 'light', 'starter', 'pro', 'studio', 'basic')),
  effective_from       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  pending_tier         TEXT
                         CHECK (pending_tier IN ('free', 'light', 'starter', 'pro', 'studio', 'basic')),
  pending_effective_at TIMESTAMPTZ,
  period_budget_cents  INTEGER NOT NULL CHECK (period_budget_cents >= 0),
  period_start         TIMESTAMPTZ,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (team_id, user_id),
  CHECK ((pending_tier IS NULL) = (pending_effective_at IS NULL)),
  CHECK (pending_tier IS DISTINCT FROM tier)
);

CREATE INDEX IF NOT EXISTS idx_team_member_plans_user ON team_member_plans(user_id);

CREATE TABLE IF NOT EXISTS team_plan_requests (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id      UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  note         TEXT CHECK (note IS NULL OR char_length(note) <= 200),
  status       TEXT NOT NULL DEFAULT 'open'
                 CHECK (status IN ('open', 'granted', 'dismissed')),
  dismissed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at    TIMESTAMPTZ,
  CHECK ((status = 'open') = (closed_at IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_team_plan_requests_open
  ON team_plan_requests(team_id, user_id)
  WHERE status = 'open';

CREATE TABLE IF NOT EXISTS team_plan_changes (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id         UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  idempotency_key TEXT NOT NULL,
  change_id       TEXT UNIQUE,
  status          TEXT NOT NULL
                    CHECK (status IN ('pending', 'requires_action', 'applied', 'failed')),
  error           TEXT
                    CHECK (error IN ('card_declined', 'authentication_failed',
                                     'stripe_unavailable', 'not_paying_owner', 'plan_unavailable')),
  changes         JSONB NOT NULL CHECK (jsonb_typeof(changes) = 'array'),
  target_counts   JSONB NOT NULL CHECK (jsonb_typeof(target_counts) = 'object'),
  charges         JSONB NOT NULL CHECK (jsonb_typeof(charges) = 'array'),
  amount_cents    INTEGER NOT NULL CHECK (amount_cents >= 0),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  settled_at      TIMESTAMPTZ,
  UNIQUE (team_id, idempotency_key),
  CHECK ((status IN ('pending', 'requires_action')) = (settled_at IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_team_plan_changes_open
  ON team_plan_changes(team_id)
  WHERE status IN ('pending', 'requires_action');
