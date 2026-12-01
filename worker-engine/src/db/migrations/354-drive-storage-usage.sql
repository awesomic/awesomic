
ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS usage_records_type_check;
ALTER TABLE usage_records ADD CONSTRAINT usage_records_type_check
  CHECK (type IN ('token', 'image_gen', 'video_gen', 'sandbox_compute', 'audio_transcription', 'connector_usage', 'drive_storage')) NOT VALID;

CREATE OR REPLACE FUNCTION usage_records_require_attachment() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.run_id IS NULL AND NEW.session_id IS NULL
     AND NOT (NEW.type IN ('audio_transcription', 'connector_usage', 'drive_storage') AND NEW.idempotency_key IS NOT NULL) THEN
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

CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_records_drive_storage_idempotency
  ON usage_records (user_id, idempotency_key)
  WHERE type = 'drive_storage' AND idempotency_key IS NOT NULL;

ALTER TABLE project_drive_state
  ADD COLUMN IF NOT EXISTS legacy_drive_copied_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS drive_used_bytes BIGINT NULL,
  ADD COLUMN IF NOT EXISTS drive_used_sampled_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS drive_storage_billed_through TIMESTAMPTZ NULL;
