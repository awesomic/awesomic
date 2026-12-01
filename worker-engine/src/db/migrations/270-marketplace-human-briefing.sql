ALTER TABLE agent_sessions
  ADD COLUMN purpose TEXT NOT NULL DEFAULT 'task_execution';

ALTER TABLE agent_sessions
  ADD CONSTRAINT agent_sessions_purpose_check
  CHECK (purpose IN ('task_execution', 'human_briefing'));

CREATE TABLE marketplace_human_briefs (
  task_id UUID PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  session_id UUID NOT NULL UNIQUE REFERENCES agent_sessions(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES marketplace_connections(id) ON DELETE CASCADE,
  marketplace_project_id BIGINT NOT NULL,
  state TEXT NOT NULL DEFAULT 'needs_input'
    CHECK (state IN ('needs_input', 'briefing', 'ready', 'approved', 'submitting', 'matching', 'matched', 'on_hold', 'failed')),
  current_revision INTEGER NOT NULL DEFAULT 0 CHECK (current_revision >= 0),
  approved_revision INTEGER CHECK (approved_revision IS NULL OR approved_revision >= 1),
  brief JSONB,
  approved_attachment_ids UUID[],
  approved_at TIMESTAMPTZ,
  approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  remote_task_id BIGINT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT marketplace_human_briefs_approval_check CHECK (
    (approved_revision IS NULL AND approved_attachment_ids IS NULL AND approved_at IS NULL)
    OR
    (approved_revision IS NOT NULL AND approved_attachment_ids IS NOT NULL AND approved_at IS NOT NULL)
  )
);

CREATE TABLE marketplace_human_create_receipts (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  request_fingerprint TEXT NOT NULL CHECK (char_length(request_fingerprint) = 64),
  task_id UUID NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, idempotency_key)
);

CREATE INDEX marketplace_human_briefs_connection_state_idx
  ON marketplace_human_briefs(connection_id, state, updated_at DESC);
