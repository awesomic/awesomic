DROP TABLE IF EXISTS project_file_mutation_operations;
DROP INDEX IF EXISTS idx_project_files_tombstone_retention;
ALTER TABLE project_files DROP COLUMN IF EXISTS purge_started_at;

DELETE FROM runtime_tokens WHERE audience = 'project.files.mutation';
ALTER TABLE runtime_tokens DROP CONSTRAINT IF EXISTS runtime_tokens_audience_check;
ALTER TABLE runtime_tokens
  ADD CONSTRAINT runtime_tokens_audience_check
  CHECK (audience IN (
    'llm.openai', 'llm.anthropic', 'llm.cursor', 'llm.openrouter', 'openrouter.image', 'templates.rag',
    'video.studio', 'app.runtime', 'runner.heartbeat', 'runner.command', 'runner.provision',
    'logs.ingest', 'preview.route'
  ));
