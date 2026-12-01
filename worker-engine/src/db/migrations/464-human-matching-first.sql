
ALTER TABLE marketplace_human_briefs
  ADD COLUMN IF NOT EXISTS matching_first BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS initial_send JSONB NULL,
  ADD COLUMN IF NOT EXISTS send_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS matching_reason_code TEXT NULL,
  ADD COLUMN IF NOT EXISTS ready_revision INTEGER NULL,
  ADD COLUMN IF NOT EXISTS delivered_revision INTEGER NULL,
  ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS suggested_task_type_id BIGINT NULL,
  ADD COLUMN IF NOT EXISTS type_mismatch_at TIMESTAMPTZ NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'marketplace_human_briefs_send_attempts_check'
                   AND conrelid = 'marketplace_human_briefs'::regclass) THEN
    ALTER TABLE marketplace_human_briefs
      ADD CONSTRAINT marketplace_human_briefs_send_attempts_check CHECK (send_attempts >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'marketplace_human_briefs_matching_reason_code_check'
                   AND conrelid = 'marketplace_human_briefs'::regclass) THEN
    ALTER TABLE marketplace_human_briefs
      ADD CONSTRAINT marketplace_human_briefs_matching_reason_code_check
      CHECK (matching_reason_code IS NULL OR matching_reason_code IN ('capacity_unavailable', 'payg_balance_unavailable'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'marketplace_human_briefs_delivered_check'
                   AND conrelid = 'marketplace_human_briefs'::regclass) THEN
    ALTER TABLE marketplace_human_briefs
      ADD CONSTRAINT marketplace_human_briefs_delivered_check
      CHECK ((delivered_revision IS NULL) = (delivered_at IS NULL));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS marketplace_human_briefs_unsent_idx
  ON marketplace_human_briefs (updated_at)
  WHERE remote_task_id IS NULL AND state <> 'failed';
CREATE INDEX IF NOT EXISTS marketplace_human_briefs_undelivered_idx
  ON marketplace_human_briefs (updated_at)
  WHERE matching_first AND remote_task_id IS NOT NULL AND ready_revision IS NOT NULL;
