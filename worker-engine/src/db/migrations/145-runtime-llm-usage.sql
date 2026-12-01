
CREATE TABLE IF NOT EXISTS runtime_llm_usage (
  id                           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_id                     UUID NOT NULL REFERENCES runtime_tokens(id) ON DELETE CASCADE,
  server_id                    UUID NOT NULL REFERENCES runtime_servers(id) ON DELETE CASCADE,
  team_id                      UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  session_id                   UUID,
  provider                     TEXT NOT NULL,
  model                        TEXT NOT NULL,
  input_tokens                 BIGINT NOT NULL DEFAULT 0,
  output_tokens                BIGINT NOT NULL DEFAULT 0,
  cache_creation_input_tokens  BIGINT NOT NULL DEFAULT 0,
  cache_read_input_tokens      BIGINT NOT NULL DEFAULT 0,
  cost_usd                     NUMERIC(10, 6) NOT NULL DEFAULT 0,
  provider_cost_usd            NUMERIC(10, 6),
  recorded_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reconciled_at                TIMESTAMPTZ,
  billed_usage_record_id       UUID
);

CREATE INDEX IF NOT EXISTS idx_runtime_llm_usage_token ON runtime_llm_usage(token_id);
CREATE INDEX IF NOT EXISTS idx_runtime_llm_usage_unreconciled
  ON runtime_llm_usage(server_id, session_id)
  WHERE reconciled_at IS NULL;
