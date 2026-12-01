CREATE TABLE IF NOT EXISTS project_runtime_target (
  project_id UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  target TEXT NOT NULL CHECK (target IN ('vercel','cloud_runner')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
