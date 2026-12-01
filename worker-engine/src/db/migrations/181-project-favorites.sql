
CREATE TABLE IF NOT EXISTS project_favorites (
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);

CREATE INDEX IF NOT EXISTS project_favorites_user_created_idx
  ON project_favorites (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS project_favorite_imports (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
