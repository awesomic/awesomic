CREATE OR REPLACE FUNCTION usage_records_require_attachment() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.run_id IS NULL AND NEW.session_id IS NULL
     AND NOT (NEW.type = 'audio_transcription' AND NEW.idempotency_key IS NOT NULL) THEN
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

DROP TRIGGER IF EXISTS trg_user_app_sessions_payer ON user_app_sessions;
DROP FUNCTION IF EXISTS app_session_payers_record();
DROP TABLE IF EXISTS app_session_payers;
