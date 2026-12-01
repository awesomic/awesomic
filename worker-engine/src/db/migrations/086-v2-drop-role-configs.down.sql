CREATE TABLE IF NOT EXISTS role_configs (
  slug           TEXT PRIMARY KEY,
  display_name   TEXT NOT NULL,
  model          TEXT NOT NULL,
  effort         TEXT,
  allowed_tools  JSONB NOT NULL DEFAULT '[]'::jsonb,
  mcp_servers    JSONB NOT NULL DEFAULT '{}'::jsonb,
  prompt_text    TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
