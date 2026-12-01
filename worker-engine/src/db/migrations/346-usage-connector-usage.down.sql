DO $$
DECLARE
  connector_count BIGINT;
BEGIN
  SELECT count(*) INTO connector_count FROM usage_records WHERE type = 'connector_usage';
  IF connector_count > 0 THEN
    RAISE EXCEPTION 'cannot roll back 346: % connector_usage rows are billing history', connector_count;
  END IF;
END;
$$;

DROP INDEX IF EXISTS idx_usage_records_connector_idempotency;

ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS usage_records_type_check;
ALTER TABLE usage_records ADD CONSTRAINT usage_records_type_check
  CHECK (type IN ('token', 'image_gen', 'video_gen', 'sandbox_compute', 'audio_transcription'));
