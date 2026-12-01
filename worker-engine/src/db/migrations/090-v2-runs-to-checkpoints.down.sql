ALTER TABLE checkpoints RENAME TO runs;

ALTER TABLE runs
  DROP CONSTRAINT IF EXISTS runs_chat_session_fkey,
  DROP CONSTRAINT IF EXISTS runs_parent_checkpoint_fkey;

ALTER TABLE runs
  DROP COLUMN IF EXISTS chat_session_id,
  DROP COLUMN IF EXISTS parent_checkpoint_id,
  DROP COLUMN IF EXISTS cwd_snapshot_path,
  DROP COLUMN IF EXISTS triggered_by,
  DROP COLUMN IF EXISTS note;

ALTER TABLE runs
  ADD COLUMN IF NOT EXISTS status            TEXT,
  ADD COLUMN IF NOT EXISTS phase             TEXT,
  ADD COLUMN IF NOT EXISTS error             TEXT,
  ADD COLUMN IF NOT EXISTS current_step_id   UUID,
  ADD COLUMN IF NOT EXISTS revision_feedback TEXT,
  ADD COLUMN IF NOT EXISTS payload           JSONB,
  ADD COLUMN IF NOT EXISTS parent_run_id     UUID,
  ADD COLUMN IF NOT EXISTS idempotency_key   TEXT,
  ADD COLUMN IF NOT EXISTS session_id        UUID,
  ADD COLUMN IF NOT EXISTS role              TEXT,
  ADD COLUMN IF NOT EXISTS started_at        TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ended_at          TIMESTAMPTZ;
