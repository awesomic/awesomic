CREATE TABLE task_chat_contexts (
  task_id UUID PRIMARY KEY
    REFERENCES tasks(id) ON DELETE CASCADE,
  project_id UUID NOT NULL
    REFERENCES projects(id) ON DELETE CASCADE,
  slug TEXT NOT NULL
    CHECK (
      char_length(slug) BETWEEN 1 AND 48
      AND slug ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$'
      AND slug !~ '--'
    ),
  initialized_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (project_id, slug)
);
