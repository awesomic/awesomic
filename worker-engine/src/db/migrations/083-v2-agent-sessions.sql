
ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS agent_provider TEXT NOT NULL DEFAULT 'claude'
    CHECK (agent_provider IN ('claude', 'codex'));

DO $$
BEGIN
  IF to_regclass('public.agent_sessions') IS NOT NULL
     AND to_regclass('public.legacy_agent_sessions') IS NULL
     AND EXISTS (
       SELECT 1
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'agent_sessions'
          AND column_name = 'run_id'
     )
  THEN
    ALTER TABLE agent_sessions RENAME TO legacy_agent_sessions;

    BEGIN
      ALTER TABLE legacy_agent_sessions
        RENAME CONSTRAINT agent_sessions_pkey TO legacy_agent_sessions_pkey;
    EXCEPTION WHEN undefined_object OR duplicate_object THEN
      NULL;
    END;

    BEGIN
      ALTER TABLE legacy_agent_sessions
        RENAME CONSTRAINT agent_sessions_run_id_fkey TO legacy_agent_sessions_run_id_fkey;
    EXCEPTION WHEN undefined_object OR duplicate_object THEN
      NULL;
    END;
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('public.idx_sessions_run') IS NOT NULL
     AND to_regclass('public.idx_legacy_sessions_run') IS NULL
  THEN
    ALTER INDEX idx_sessions_run RENAME TO idx_legacy_sessions_run;
  END IF;

  IF to_regclass('public.idx_sessions_status_active') IS NOT NULL
     AND to_regclass('public.idx_legacy_sessions_status_active') IS NULL
  THEN
    ALTER INDEX idx_sessions_status_active RENAME TO idx_legacy_sessions_status_active;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS agent_sessions (
  id                  UUID PRIMARY KEY,
  task_id             UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  provider            TEXT NOT NULL DEFAULT 'claude'
                      CHECK (provider IN ('claude', 'codex')),
  provider_session_id TEXT,
  provider_options    JSONB NOT NULL DEFAULT '{}'::jsonb,
  cwd_path            TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'idle'
                      CHECK (status IN ('idle', 'running', 'interrupted', 'error', 'archived')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_message_at     TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS agent_sessions_one_active_per_task
  ON agent_sessions (task_id)
  WHERE status <> 'archived';

CREATE INDEX IF NOT EXISTS agent_sessions_task_id_created_idx
  ON agent_sessions (task_id, created_at DESC);

CREATE INDEX IF NOT EXISTS agent_sessions_status_idx
  ON agent_sessions (status)
  WHERE status IN ('running', 'interrupted', 'error');
