
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_agent_provider_check;
ALTER TABLE tasks
  ADD CONSTRAINT tasks_agent_provider_check
  CHECK (agent_provider IN ('claude', 'codex', 'opencode', 'cursor'));

ALTER TABLE agent_sessions DROP CONSTRAINT IF EXISTS agent_sessions_provider_check;
ALTER TABLE agent_sessions
  ADD CONSTRAINT agent_sessions_provider_check
  CHECK (provider IN ('claude', 'codex', 'opencode', 'cursor'));

ALTER TABLE scheduled_runs DROP CONSTRAINT IF EXISTS scheduled_runs_provider_check;
ALTER TABLE scheduled_runs
  ADD CONSTRAINT scheduled_runs_provider_check
  CHECK (provider IN ('claude', 'codex', 'opencode', 'cursor'));
