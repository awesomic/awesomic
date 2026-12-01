
DELETE FROM runtime_tokens WHERE audience = 'llm.openrouter';

ALTER TABLE runtime_tokens DROP CONSTRAINT IF EXISTS runtime_tokens_audience_check;
ALTER TABLE runtime_tokens
  ADD CONSTRAINT runtime_tokens_audience_check
  CHECK (audience IN (
    'llm.openai', 'llm.anthropic', 'llm.cursor', 'openrouter.image', 'templates.rag',
    'video.studio', 'app.runtime', 'runner.heartbeat', 'runner.command', 'logs.ingest', 'preview.route'
  ));
