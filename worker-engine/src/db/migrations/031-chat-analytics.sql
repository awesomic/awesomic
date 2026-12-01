
CREATE TABLE IF NOT EXISTS chat_analytics (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id     UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  event_type  TEXT NOT NULL CHECK (event_type IN ('questions_shown', 'answer_selected', 'answers_submitted')),
  payload     JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_chat_analytics_task ON chat_analytics(task_id, created_at DESC);
CREATE INDEX idx_chat_analytics_type ON chat_analytics(event_type, created_at DESC);
