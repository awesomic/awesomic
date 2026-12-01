CREATE TABLE IF NOT EXISTS sandbox_llm_usage (
  id                           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id                   TEXT NOT NULL,
  token_identity               TEXT NOT NULL,
  sandbox_name                 TEXT NOT NULL,
  session_id                   UUID,
  turn_scope                   TEXT,
  team_id                      UUID,           -- resolved at capture; nullable, settled later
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

CREATE UNIQUE INDEX IF NOT EXISTS uq_sandbox_llm_usage_attempt
  ON sandbox_llm_usage(attempt_id);
CREATE INDEX IF NOT EXISTS idx_sandbox_llm_usage_token
  ON sandbox_llm_usage(token_identity);
CREATE INDEX IF NOT EXISTS idx_sandbox_llm_usage_unreconciled
  ON sandbox_llm_usage(session_id, turn_scope) WHERE reconciled_at IS NULL;
