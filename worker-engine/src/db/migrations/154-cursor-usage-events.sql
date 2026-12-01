
CREATE TABLE IF NOT EXISTS cursor_usage_events (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  occurred_at          TIMESTAMPTZ NOT NULL,
  cursor_user_email    TEXT NOT NULL,
  model                TEXT NOT NULL,
  input_tokens         BIGINT NOT NULL DEFAULT 0,
  output_tokens        BIGINT NOT NULL DEFAULT 0,
  cache_write_tokens   BIGINT NOT NULL DEFAULT 0,
  cache_read_tokens    BIGINT NOT NULL DEFAULT 0,
  cost_usd             NUMERIC(12, 6) NOT NULL DEFAULT 0,
  is_chargeable        BOOLEAN NOT NULL DEFAULT TRUE,
  dedup_key            TEXT NOT NULL UNIQUE,
  recorded_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cursor_usage_events_occurred_at ON cursor_usage_events(occurred_at);
