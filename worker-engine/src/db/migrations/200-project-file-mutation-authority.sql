
ALTER TABLE runtime_tokens DROP CONSTRAINT IF EXISTS runtime_tokens_audience_check;
ALTER TABLE runtime_tokens
  ADD CONSTRAINT runtime_tokens_audience_check
  CHECK (audience IN (
    'llm.openai', 'llm.anthropic', 'llm.cursor', 'llm.openrouter', 'openrouter.image', 'templates.rag',
    'project.files.mutation', 'video.studio', 'app.runtime', 'runner.heartbeat', 'runner.command',
    'runner.provision', 'logs.ingest', 'preview.route'
  ));

ALTER TABLE project_files
  ADD COLUMN IF NOT EXISTS purge_started_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_project_files_tombstone_retention
  ON project_files (deleted_at ASC, id ASC)
  WHERE deleted_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS project_file_mutation_operations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  file_id UUID NOT NULL REFERENCES project_files(id) ON DELETE CASCADE,
  operation TEXT NOT NULL CHECK (operation IN ('delete', 'restore')),
  workspace_path TEXT,
  descriptor JSONB NOT NULL,
  expected_deleted_at TIMESTAMPTZ,
  receipt_hash TEXT NOT NULL CHECK (receipt_hash ~ '^[a-f0-9]{64}$'),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  filesystem_proof JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_project_file_mutation_operations_expiry
  ON project_file_mutation_operations (expires_at)
  WHERE consumed_at IS NULL;
