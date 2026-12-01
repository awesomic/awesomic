CREATE TABLE IF NOT EXISTS marketplace_talent_identities (
  user_id              UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  marketplace_talent_id BIGINT NOT NULL UNIQUE CHECK (marketplace_talent_id > 0),
  linked_via           TEXT NOT NULL CHECK (linked_via IN ('email', 'manual')),
  linked_by            UUID REFERENCES users(id) ON DELETE SET NULL,
  linked_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS marketplace_talent_link_checks (
  user_id    UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
