
CREATE TABLE IF NOT EXISTS user_marketing_visitors (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  visitor_uuid UUID NOT NULL,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  link_method TEXT NOT NULL
    CONSTRAINT user_marketing_visitors_link_method_check
    CHECK (link_method IN ('register', 'invite_register', 'invite_accept', 'sign_in')),
  synced_at TIMESTAMPTZ NULL,
  PRIMARY KEY (user_id, visitor_uuid)
);
