
CREATE TABLE IF NOT EXISTS user_sign_ins (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id                 UUID NULL REFERENCES teams(id) ON DELETE SET NULL,
  signed_in_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  method                  TEXT NOT NULL,
  impersonated_by_user_id UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT user_sign_ins_method_check CHECK (method IN (
    'password', 'register', 'email_verify', 'access_claim',
    'google', 'facebook', 'linkedin', 'marketplace', 'dev_login', 'qr_login', 'impersonation'
  )),
  CONSTRAINT user_sign_ins_impersonation_check CHECK (method = 'impersonation' OR impersonated_by_user_id IS NULL)
);
CREATE INDEX IF NOT EXISTS idx_user_sign_ins_user_time ON user_sign_ins (user_id, signed_in_at DESC);
CREATE INDEX IF NOT EXISTS idx_user_sign_ins_time ON user_sign_ins (signed_in_at);

CREATE TABLE IF NOT EXISTS user_daily_activity (
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id       UUID NULL REFERENCES teams(id) ON DELETE SET NULL,
  day           DATE NOT NULL,
  first_seen_at TIMESTAMPTZ NOT NULL,
  last_seen_at  TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id, day),
  CONSTRAINT user_daily_activity_seen_order_check CHECK (last_seen_at >= first_seen_at)
);
CREATE INDEX IF NOT EXISTS idx_user_daily_activity_day ON user_daily_activity (day);
