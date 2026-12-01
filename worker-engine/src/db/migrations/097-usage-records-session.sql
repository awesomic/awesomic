
ALTER TABLE usage_records
  ADD COLUMN session_id UUID REFERENCES agent_sessions(id) ON DELETE CASCADE;

ALTER TABLE usage_records ALTER COLUMN run_id DROP NOT NULL;

ALTER TABLE usage_records
  ADD CONSTRAINT usage_records_attach_chk
  CHECK ((run_id IS NOT NULL) <> (session_id IS NOT NULL));

CREATE INDEX idx_usage_records_session ON usage_records(session_id);
