
CREATE TABLE IF NOT EXISTS instance_provider_keys (
  provider TEXT PRIMARY KEY CHECK (provider IN ('anthropic', 'openai', 'openrouter')),
  ciphertext TEXT NOT NULL,
  masked_tail TEXT NOT NULL,
  updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
