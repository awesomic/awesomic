
ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS usage_records_type_check;
ALTER TABLE usage_records ADD CONSTRAINT usage_records_type_check
  CHECK (type IN ('token', 'image_gen', 'video_gen', 'sandbox_compute', 'audio_transcription'));

ALTER TABLE usage_records
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS usage_records_attach_chk;
ALTER TABLE usage_records ADD CONSTRAINT usage_records_attach_chk
  CHECK (
    ((run_id IS NOT NULL) <> (session_id IS NOT NULL))
    OR (
      type = 'audio_transcription'
      AND run_id IS NULL
      AND session_id IS NULL
      AND idempotency_key IS NOT NULL
    )
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_records_audio_idempotency
  ON usage_records (user_id, idempotency_key)
  WHERE type = 'audio_transcription' AND idempotency_key IS NOT NULL;
