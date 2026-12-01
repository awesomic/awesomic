
DROP INDEX IF EXISTS agent_sessions_status_idx;
DROP INDEX IF EXISTS agent_sessions_task_id_created_idx;
DROP INDEX IF EXISTS agent_sessions_one_active_per_task;
DROP TABLE IF EXISTS agent_sessions CASCADE;

DO $$
BEGIN
  IF to_regclass('public.legacy_agent_sessions') IS NOT NULL
     AND to_regclass('public.agent_sessions') IS NULL
  THEN
    BEGIN
      ALTER TABLE legacy_agent_sessions
        RENAME CONSTRAINT legacy_agent_sessions_pkey TO agent_sessions_pkey;
    EXCEPTION WHEN undefined_object OR duplicate_object THEN
      NULL;
    END;

    BEGIN
      ALTER TABLE legacy_agent_sessions
        RENAME CONSTRAINT legacy_agent_sessions_run_id_fkey TO agent_sessions_run_id_fkey;
    EXCEPTION WHEN undefined_object OR duplicate_object THEN
      NULL;
    END;

    ALTER TABLE legacy_agent_sessions RENAME TO agent_sessions;
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('public.idx_legacy_sessions_run') IS NOT NULL
     AND to_regclass('public.idx_sessions_run') IS NULL
  THEN
    ALTER INDEX idx_legacy_sessions_run RENAME TO idx_sessions_run;
  END IF;

  IF to_regclass('public.idx_legacy_sessions_status_active') IS NOT NULL
     AND to_regclass('public.idx_sessions_status_active') IS NULL
  THEN
    ALTER INDEX idx_legacy_sessions_status_active RENAME TO idx_sessions_status_active;
  END IF;
END $$;

ALTER TABLE tasks DROP COLUMN IF EXISTS agent_provider;
