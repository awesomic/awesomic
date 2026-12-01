DELETE FROM runtime_tokens WHERE audience = 'browser.browse';
ALTER TABLE runtime_tokens DROP CONSTRAINT IF EXISTS runtime_tokens_audience_check;
ALTER TABLE runtime_tokens ADD CONSTRAINT runtime_tokens_audience_check CHECK (audience IN ('llm.openai','llm.anthropic','llm.cursor','llm.openrouter','openrouter.image','templates.rag','project.files.mutation','site.management','video.studio','app.runtime','memory','transfer','studio.tools','runner.heartbeat','runner.command','runner.provision','logs.ingest','preview.route'));
