
CREATE TABLE IF NOT EXISTS app_session_payers (
  composio_session_id TEXT PRIMARY KEY CHECK (char_length(composio_session_id) BETWEEN 1 AND 200),
  user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id             UUID REFERENCES teams(id) ON DELETE SET NULL,
  agent_session_id    UUID REFERENCES agent_sessions(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS app_session_payers_user_idx ON app_session_payers (user_id);
CREATE INDEX IF NOT EXISTS app_session_payers_chat_idx ON app_session_payers (agent_session_id);

CREATE OR REPLACE FUNCTION app_session_payers_record() RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO app_session_payers (composio_session_id, user_id, team_id, agent_session_id)
  SELECT NEW.composio_session_id, NEW.user_id, t.team_id, NEW.agent_session_id
    FROM agent_sessions s JOIN tasks t ON t.id = s.task_id
   WHERE s.id = NEW.agent_session_id
  ON CONFLICT (composio_session_id) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_user_app_sessions_payer ON user_app_sessions;
CREATE TRIGGER trg_user_app_sessions_payer
  AFTER INSERT OR UPDATE OF composio_session_id ON user_app_sessions
  FOR EACH ROW EXECUTE FUNCTION app_session_payers_record();

INSERT INTO app_session_payers (composio_session_id, user_id, team_id, agent_session_id, created_at)
SELECT uas.composio_session_id, uas.user_id, t.team_id, uas.agent_session_id, uas.created_at
  FROM user_app_sessions uas
  JOIN agent_sessions s ON s.id = uas.agent_session_id
  JOIN tasks t ON t.id = s.task_id
ON CONFLICT (composio_session_id) DO NOTHING;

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
