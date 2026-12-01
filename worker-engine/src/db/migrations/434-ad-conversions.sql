
CREATE TABLE IF NOT EXISTS ad_conversions (
  platform TEXT NOT NULL
    CONSTRAINT ad_conversions_platform_check CHECK (platform IN ('linkedin')),
  event TEXT NOT NULL
    CONSTRAINT ad_conversions_event_check CHECK (event IN ('account_created')),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  click_id TEXT NULL
    CONSTRAINT ad_conversions_click_id_check CHECK (length(click_id) BETWEEN 1 AND 2048),
  happened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error TEXT NULL,
  sent_at TIMESTAMPTZ NULL,
  rejected_at TIMESTAMPTZ NULL,
  PRIMARY KEY (platform, event, user_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS ad_conversions_click_id_key
  ON ad_conversions (platform, event, click_id)
  WHERE click_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS ad_conversions_waiting_idx
  ON ad_conversions (platform, next_attempt_at)
  WHERE sent_at IS NULL AND rejected_at IS NULL;

CREATE INDEX IF NOT EXISTS ad_conversions_happened_at_idx
  ON ad_conversions (happened_at);

CREATE INDEX IF NOT EXISTS ad_conversions_user_id_idx
  ON ad_conversions (user_id);
