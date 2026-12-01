DO $$
DECLARE
  detached_count BIGINT;
BEGIN
  SELECT count(*) INTO detached_count
    FROM usage_records
   WHERE (run_id IS NULL AND session_id IS NULL
          AND NOT (type = 'audio_transcription' AND idempotency_key IS NOT NULL))
      OR (funding_source = 'personal_subscription' AND provider_auth_selection_id IS NULL);
  IF detached_count > 0 THEN
    RAISE EXCEPTION 'cannot roll back 342: % detached usage rows are billing history', detached_count;
  END IF;
END;
$$;

DROP TRIGGER IF EXISTS trg_usage_records_require_attachment ON usage_records;
DROP FUNCTION IF EXISTS usage_records_require_attachment();

ALTER TABLE usage_records
  DROP CONSTRAINT usage_records_session_id_fkey,
  DROP CONSTRAINT usage_records_run_id_fkey,
  DROP CONSTRAINT usage_records_provider_auth_selection_id_fkey,
  DROP CONSTRAINT usage_records_attach_chk,
  DROP CONSTRAINT usage_records_personal_funding_check;

ALTER TABLE usage_records
  ADD CONSTRAINT usage_records_session_id_fkey
    FOREIGN KEY (session_id) REFERENCES agent_sessions(id) ON DELETE CASCADE,
  ADD CONSTRAINT usage_records_run_id_fkey
    FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE,
  ADD CONSTRAINT usage_records_provider_auth_selection_id_fkey
    FOREIGN KEY (provider_auth_selection_id) REFERENCES provider_auth_selections(id) ON DELETE CASCADE,
  ADD CONSTRAINT usage_records_attach_chk
    CHECK (
      ((run_id IS NOT NULL) <> (session_id IS NOT NULL))
      OR (
        type = 'audio_transcription'
        AND run_id IS NULL
        AND session_id IS NULL
        AND idempotency_key IS NOT NULL
      )
    ),
  ADD CONSTRAINT usage_records_personal_funding_check
    CHECK (
      (
        auth_source IN ('user_subscription', 'custom_proxy')
        AND funding_source = 'personal_subscription'
        AND type = 'token'
        AND provider_auth_selection_id IS NOT NULL
      )
      OR
      (
        auth_source = 'studio'
        AND funding_source = 'studio'
      )
    );
