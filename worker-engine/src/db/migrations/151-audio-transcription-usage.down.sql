DROP INDEX IF EXISTS idx_usage_records_audio_idempotency;

DELETE FROM usage_records WHERE type = 'audio_transcription';

ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS usage_records_attach_chk;
ALTER TABLE usage_records ADD CONSTRAINT usage_records_attach_chk
  CHECK ((run_id IS NOT NULL) <> (session_id IS NOT NULL));

ALTER TABLE usage_records DROP COLUMN IF EXISTS idempotency_key;

ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS usage_records_type_check;
ALTER TABLE usage_records ADD CONSTRAINT usage_records_type_check
  CHECK (type IN ('token', 'image_gen', 'video_gen', 'sandbox_compute'));
