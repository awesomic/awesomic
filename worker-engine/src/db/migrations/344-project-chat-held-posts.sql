CREATE TABLE project_chat_held_posts (
  id UUID PRIMARY KEY,
  source_task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  source_message_id UUID NOT NULL,
  target_task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX project_chat_held_posts_created ON project_chat_held_posts (created_at);
CREATE INDEX project_chat_held_posts_source ON project_chat_held_posts (source_message_id);
