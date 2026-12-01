
CREATE TABLE IF NOT EXISTS runtime_tokens (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash    TEXT NOT NULL,
  audience      TEXT NOT NULL
                CHECK (audience IN (
                  'llm.openai', 'llm.anthropic', 'openrouter.image', 'templates.rag',
                  'runner.heartbeat', 'runner.command', 'logs.ingest', 'preview.route'
                )),
  team_id       UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  server_id     UUID NOT NULL REFERENCES runtime_servers(id) ON DELETE CASCADE,
  project_id    UUID REFERENCES projects(id) ON DELETE CASCADE,
  session_id    UUID,
  expires_at    TIMESTAMPTZ NOT NULL,
  revoked_at    TIMESTAMPTZ,
  last_seen_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_tokens_hash ON runtime_tokens(token_hash);
CREATE INDEX IF NOT EXISTS idx_runtime_tokens_server_live
  ON runtime_tokens(server_id)
  WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_runtime_tokens_audience
  ON runtime_tokens(server_id, audience)
  WHERE revoked_at IS NULL;
