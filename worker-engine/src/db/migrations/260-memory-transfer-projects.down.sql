DROP TRIGGER IF EXISTS memory_transfer_saves_bounds ON memory_transfer_saves;
DROP TRIGGER IF EXISTS project_creation_provenance_bounds ON project_creation_provenance;
DROP FUNCTION IF EXISTS enforce_memory_transfer_write_bounds();
DROP TABLE IF EXISTS memory_transfer_saves;
DROP TABLE IF EXISTS project_creation_provenance;
DROP TABLE IF EXISTS memory_transfer_actions;
ALTER TABLE runtime_tokens DROP CONSTRAINT IF EXISTS runtime_tokens_audience_check;
ALTER TABLE runtime_tokens ADD CONSTRAINT runtime_tokens_audience_check CHECK (audience IN ('llm.openai','llm.anthropic','llm.cursor','llm.openrouter','openrouter.image','templates.rag','project.files.mutation','site.management','video.studio','app.runtime','memory','runner.heartbeat','runner.command','runner.provision','logs.ingest','preview.route'));
