ALTER TABLE tasks
  ADD COLUMN source TEXT NOT NULL DEFAULT 'agent';

ALTER TABLE tasks
  ADD CONSTRAINT tasks_source_check CHECK (source IN ('agent', 'human'));

ALTER TABLE projects
  ADD COLUMN marketplace_project_id BIGINT;

CREATE UNIQUE INDEX projects_team_marketplace_project_unique
  ON projects(team_id, marketplace_project_id)
  WHERE marketplace_project_id IS NOT NULL;

CREATE TABLE marketplace_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL UNIQUE REFERENCES teams(id) ON DELETE CASCADE,
  marketplace_company_id BIGINT NOT NULL UNIQUE,
  connected_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  connected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  subscription_synced_at TIMESTAMPTZ
);

CREATE TABLE marketplace_identities (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  marketplace_user_id BIGINT NOT NULL UNIQUE,
  connection_id UUID NOT NULL REFERENCES marketplace_connections(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE marketplace_tasks (
  task_id UUID PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  marketplace_task_id BIGINT NOT NULL UNIQUE,
  connection_id UUID NOT NULL REFERENCES marketplace_connections(id) ON DELETE CASCADE,
  hash TEXT NOT NULL UNIQUE,
  status_id INTEGER NOT NULL,
  status_title TEXT NOT NULL,
  type_title TEXT NOT NULL,
  talent JSONB,
  unread_count INTEGER NOT NULL DEFAULT 0 CHECK (unread_count >= 0),
  archive BOOLEAN NOT NULL DEFAULT FALSE,
  source_updated_at TIMESTAMPTZ NOT NULL,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_event_id TEXT,
  last_event_occurred_at TIMESTAMPTZ,
  CONSTRAINT marketplace_tasks_event_pair_check CHECK (
    (last_event_id IS NULL) = (last_event_occurred_at IS NULL)
  )
);

CREATE INDEX marketplace_tasks_connection_updated_idx
  ON marketplace_tasks(connection_id, source_updated_at DESC);

CREATE TABLE marketplace_webhook_events (
  event_id TEXT PRIMARY KEY CHECK (char_length(event_id) BETWEEN 1 AND 128),
  connection_id UUID NOT NULL REFERENCES marketplace_connections(id) ON DELETE CASCADE,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  event TEXT NOT NULL CHECK (event IN ('task.updated', 'task.status_changed', 'timeline.changed', 'timeline.read')),
  item_id TEXT CHECK (item_id IS NULL OR char_length(item_id) BETWEEN 1 AND 128),
  occurred_at TIMESTAMPTZ NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX marketplace_webhook_events_task_processed_idx
  ON marketplace_webhook_events(task_id, processed_at DESC);
