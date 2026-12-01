
ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS usage_records_type_check;
ALTER TABLE usage_records ADD CONSTRAINT usage_records_type_check
  CHECK (type IN ('token', 'image_gen', 'video_gen', 'sandbox_compute', 'audio_transcription', 'connector_usage'));

DROP INDEX IF EXISTS idx_usage_records_connector_idempotency;
CREATE UNIQUE INDEX idx_usage_records_connector_idempotency
  ON usage_records (idempotency_key)
  WHERE type = 'connector_usage';
