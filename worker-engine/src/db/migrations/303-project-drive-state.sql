CREATE TABLE IF NOT EXISTS project_drive_state (
  project_id            UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  last_turn_ended_at    TIMESTAMPTZ NULL,
  last_detached_session_id UUID NULL,
  last_detached_task_id    UUID NULL,
  bootstrapped_drive_id TEXT NULL
);
