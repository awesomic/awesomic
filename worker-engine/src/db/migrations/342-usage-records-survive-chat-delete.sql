
ALTER TABLE usage_records
  DROP CONSTRAINT usage_records_session_id_fkey,
  DROP CONSTRAINT usage_records_run_id_fkey,
  DROP CONSTRAINT usage_records_provider_auth_selection_id_fkey,
  DROP CONSTRAINT usage_records_attach_chk,
  DROP CONSTRAINT usage_records_personal_funding_check;

ALTER TABLE usage_records
  ADD CONSTRAINT usage_records_session_id_fkey
    FOREIGN KEY (session_id) REFERENCES agent_sessions(id) ON DELETE SET NULL NOT VALID,
  ADD CONSTRAINT usage_records_run_id_fkey
    FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE SET NULL NOT VALID,
  ADD CONSTRAINT usage_records_provider_auth_selection_id_fkey
    FOREIGN KEY (provider_auth_selection_id) REFERENCES provider_auth_selections(id) ON DELETE SET NULL NOT VALID,
  ADD CONSTRAINT usage_records_attach_chk
    CHECK (run_id IS NULL OR session_id IS NULL) NOT VALID,
  ADD CONSTRAINT usage_records_personal_funding_check
    CHECK (
      (
        auth_source IN ('user_subscription', 'custom_proxy')
        AND funding_source = 'personal_subscription'
        AND type = 'token'
      )
      OR
      (
        auth_source = 'studio'
        AND funding_source = 'studio'
      )
    ) NOT VALID;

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

DROP TRIGGER IF EXISTS trg_usage_records_require_attachment ON usage_records;
CREATE TRIGGER trg_usage_records_require_attachment
  BEFORE INSERT ON usage_records
  FOR EACH ROW EXECUTE FUNCTION usage_records_require_attachment();
