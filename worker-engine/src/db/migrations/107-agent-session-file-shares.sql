
CREATE TABLE IF NOT EXISTS agent_session_file_shares (
  session_id UUID NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  path       TEXT NOT NULL CHECK (path <> ''),
  visibility TEXT NOT NULL DEFAULT 'team'
             CHECK (visibility IN ('private', 'team', 'public')),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (session_id, path)
);

CREATE INDEX IF NOT EXISTS idx_agent_session_file_shares_public
  ON agent_session_file_shares(session_id, path)
  WHERE visibility = 'public';

CREATE TRIGGER trg_agent_session_file_shares_updated_at
  BEFORE UPDATE ON agent_session_file_shares
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
