CREATE TABLE IF NOT EXISTS chat_run_summaries (
  task_id              UUID PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,   -- agent thread or 1:1 agent chat
  session_id           UUID NULL REFERENCES agent_sessions(id) ON DELETE SET NULL,
  agent_provider       TEXT NOT NULL,
  agent_model          TEXT NULL,                    -- "Opus 5.5"
  status               TEXT NOT NULL,
  cause                TEXT NULL,
  steps                INTEGER NOT NULL DEFAULT 0,
  pending_question_ids UUID[] NOT NULL DEFAULT '{}',
  turn_author_id       UUID NULL REFERENCES users(id) ON DELETE SET NULL,   -- who started the current turn (pays, gets "needs you")
  started_at           TIMESTAMPTZ NULL,
  settled_at           TIMESTAMPTZ NULL,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  rev                  BIGINT NOT NULL DEFAULT 1,
  CONSTRAINT chat_run_summaries_provider_check CHECK (agent_provider IN ('claude','codex','opencode','cursor')),  -- = tasks CHECK (142/153)
  CONSTRAINT chat_run_summaries_model_check CHECK (agent_model IS NULL OR char_length(agent_model) <= 80),
  CONSTRAINT chat_run_summaries_status_check CHECK (status IN ('working','needs_input','done','failed')),         -- v2 superset
  CONSTRAINT chat_run_summaries_cause_check CHECK (cause IS NULL OR cause ~ '^[a-z0-9_]{1,64}$'),
  CONSTRAINT chat_run_summaries_steps_check CHECK (steps >= 0),
  CONSTRAINT chat_run_summaries_pending_check CHECK (cardinality(pending_question_ids) <= 8),
  CONSTRAINT chat_run_summaries_needs_check CHECK ((status = 'needs_input') = (cardinality(pending_question_ids) > 0))
);
CREATE INDEX IF NOT EXISTS idx_chat_run_summaries_author_needs ON chat_run_summaries (turn_author_id)
  WHERE status = 'needs_input';
