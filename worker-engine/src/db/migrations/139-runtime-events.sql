
CREATE TABLE IF NOT EXISTS runtime_events (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  runtime_server_id  UUID NOT NULL REFERENCES runtime_servers(id) ON DELETE CASCADE,
  seq                BIGINT NOT NULL,
  type               TEXT NOT NULL,
  payload            JSONB NOT NULL DEFAULT '{}'::jsonb,
  actor_user_id      UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (runtime_server_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_runtime_events_server_seq
  ON runtime_events(runtime_server_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_runtime_events_type
  ON runtime_events(type, created_at DESC);
