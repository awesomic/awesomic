CREATE TABLE IF NOT EXISTS browser_profiles (
  project_id       UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state_ciphertext BYTEA,
  last_active_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_id, user_id)
);

CREATE INDEX IF NOT EXISTS browser_profiles_user_idx ON browser_profiles (user_id);

CREATE TABLE IF NOT EXISTS browser_history (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  url        TEXT NOT NULL CHECK (char_length(url) BETWEEN 1 AND 4096),
  title      TEXT NOT NULL DEFAULT '' CHECK (char_length(title) <= 500),
  visited_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT browser_history_visit_key UNIQUE (project_id, user_id, url)
);

CREATE INDEX IF NOT EXISTS browser_history_recent_idx ON browser_history (user_id, project_id, visited_at DESC);

CREATE TABLE IF NOT EXISTS browser_logins (
  id               UUID PRIMARY KEY,
  scope_type       TEXT NOT NULL CHECK (scope_type IN ('user', 'project')),
  scope_id         UUID NOT NULL,
  owner_user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  site             TEXT NOT NULL CHECK (site ~ '^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$'),
  cookie_count     INTEGER NOT NULL CHECK (cookie_count BETWEEN 1 AND 3000),
  value_ciphertext BYTEA NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT browser_logins_scope_owner_site_key UNIQUE (scope_type, scope_id, owner_user_id, site),
  CONSTRAINT browser_logins_user_scope_owner CHECK (scope_type <> 'user' OR scope_id = owner_user_id)
);

CREATE INDEX IF NOT EXISTS browser_logins_owner_idx ON browser_logins (owner_user_id);
CREATE UNIQUE INDEX IF NOT EXISTS browser_logins_project_site_key ON browser_logins (scope_id, site)
  WHERE scope_type = 'project';
