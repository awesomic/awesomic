CREATE TABLE IF NOT EXISTS team_included_seats (
  id                     UUID PRIMARY KEY,
  team_id                UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  talent_subscription_id TEXT,
  tier                   TEXT NOT NULL CHECK (tier IN ('light')),
  buyer_user_id          UUID,
  holder_user_id         UUID,
  status                 TEXT NOT NULL
                           CHECK (status IN ('awaiting_team', 'awaiting_holder', 'held', 'discount_only', 'ended')),
  discount_cents         INTEGER NOT NULL CHECK (discount_cents >= 0),
  created_at             TIMESTAMPTZ,
  ended_at               TIMESTAMPTZ,
  synced_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_team_included_seats_team ON team_included_seats(team_id);

ALTER TABLE team_member_plans
  ADD COLUMN IF NOT EXISTS included_seat_id UUID
    CONSTRAINT team_member_plans_included_seat_is_light CHECK (included_seat_id IS NULL OR tier = 'light');

CREATE UNIQUE INDEX IF NOT EXISTS uq_team_member_plans_included_seat
  ON team_member_plans(included_seat_id) WHERE included_seat_id IS NOT NULL;

ALTER TABLE team_agent_subscriptions ADD COLUMN IF NOT EXISTS ends_at TIMESTAMPTZ;
