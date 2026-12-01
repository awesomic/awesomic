DO $$
DECLARE
  storage_count BIGINT;
BEGIN
  SELECT count(*) INTO storage_count FROM usage_records WHERE type = 'drive_storage';
  IF storage_count > 0 THEN
    RAISE EXCEPTION 'cannot roll back 354: % drive_storage usage rows are billing history', storage_count;
  END IF;
END;
$$;

ALTER TABLE project_drive_state
  DROP COLUMN IF EXISTS drive_storage_billed_through,
  DROP COLUMN IF EXISTS drive_used_sampled_at,
  DROP COLUMN IF EXISTS drive_used_bytes,
  DROP COLUMN IF EXISTS legacy_drive_copied_at;

DROP INDEX IF EXISTS idx_usage_records_drive_storage_idempotency;


CREATE OR REPLACE FUNCTION usage_records_require_attachment() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.run_id IS NULL AND NEW.session_id IS NULL
     AND NOT (NEW.type IN ('audio_transcription', 'connector_usage') AND NEW.idempotency_key IS NOT NULL) THEN
    RAISE EXCEPTION 'usage record must attach to a run or a session'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'usage_records_attach_chk';
  END IF;
  IF NEW.funding_source = 'personal_subscription' AND NEW.provider_auth_selection_id IS NULL THEN
    RAISE EXCEPTION 'personal-subscription usage must name its provider auth selection'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'usage_records_personal_funding_check';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS usage_records_type_check;
ALTER TABLE usage_records ADD CONSTRAINT usage_records_type_check
  CHECK (type IN ('token', 'image_gen', 'video_gen', 'sandbox_compute', 'audio_transcription', 'connector_usage'));
