
CREATE TABLE IF NOT EXISTS admin_user_activity (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  first_active_at TIMESTAMPTZ NOT NULL,
  last_active_at TIMESTAMPTZ NOT NULL
);
