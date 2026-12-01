CREATE TABLE IF NOT EXISTS safety_screen_state (
  user_id           UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  cursor_created_at TIMESTAMPTZ,
  cursor_message_id UUID,
  last_claimed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_status       TEXT CHECK (last_status IS NULL OR last_status IN ('clean', 'reported', 'failed')),
  last_error_code   TEXT CHECK (last_error_code IS NULL OR char_length(last_error_code) <= 80),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS safety_reports (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category    TEXT NOT NULL CHECK (category IN (
                'attack_on_studio', 'attack_on_third_party', 'credential_theft',
                'malware', 'fraud', 'illegal_content', 'other_abuse')),
  severity    TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
  reasoning   TEXT NOT NULL CHECK (char_length(reasoning) BETWEEN 1 AND 600),
  message_ids UUID[] NOT NULL CHECK (cardinality(message_ids) BETWEEN 1 AND 5),
  evidence    JSONB NOT NULL CHECK (jsonb_typeof(evidence) = 'array'),
  model       TEXT NOT NULL CHECK (char_length(model) <= 80),
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'actioned', 'dismissed')),
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_safety_reports_status_created ON safety_reports (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_safety_reports_message_ids ON safety_reports USING GIN (message_ids);
CREATE INDEX IF NOT EXISTS idx_safety_reports_user ON safety_reports (user_id);
