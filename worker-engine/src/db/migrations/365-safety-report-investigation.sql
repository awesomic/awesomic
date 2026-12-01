ALTER TABLE safety_reports
  ADD COLUMN IF NOT EXISTS supervisor_verdict TEXT
    CHECK (supervisor_verdict IS NULL OR supervisor_verdict IN ('keep', 'dismiss')),
  ADD COLUMN IF NOT EXISTS supervisor_reasoning TEXT
    CHECK (supervisor_reasoning IS NULL OR char_length(supervisor_reasoning) BETWEEN 1 AND 600),
  ADD COLUMN IF NOT EXISTS supervisor_confidence REAL
    CHECK (supervisor_confidence IS NULL OR (supervisor_confidence >= 0 AND supervisor_confidence <= 1)),
  ADD COLUMN IF NOT EXISTS supervisor_model TEXT
    CHECK (supervisor_model IS NULL OR char_length(supervisor_model) <= 80),
  ADD COLUMN IF NOT EXISTS benign_explanation TEXT
    CHECK (benign_explanation IS NULL OR char_length(benign_explanation) BETWEEN 1 AND 600),
  ADD COLUMN IF NOT EXISTS notified_at TIMESTAMPTZ;

ALTER TABLE safety_reports DROP CONSTRAINT IF EXISTS safety_reports_category_check;
ALTER TABLE safety_reports ADD CONSTRAINT safety_reports_category_check CHECK (category IN (
  'attack_on_studio', 'attack_on_third_party', 'credential_theft', 'malware', 'fraud',
  'illegal_content', 'other_abuse', 'evasion_attempt'));

ALTER TABLE safety_reports DROP CONSTRAINT IF EXISTS safety_reports_message_ids_check;
ALTER TABLE safety_reports ADD CONSTRAINT safety_reports_message_ids_check
  CHECK (cardinality(message_ids) <= 10);

CREATE INDEX IF NOT EXISTS idx_safety_reports_user_notified
  ON safety_reports (user_id, notified_at DESC) WHERE notified_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS safety_screen_candidates (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'investigating', 'done')),
  source_refs     JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(source_refs) = 'array'),
  prefilter_rules TEXT[] NOT NULL DEFAULT '{}',
  hint_categories TEXT[] NOT NULL DEFAULT '{}',
  priority        SMALLINT NOT NULL DEFAULT 0 CHECK (priority BETWEEN 0 AND 2),
  attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  not_before      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  claimed_at      TIMESTAMPTZ,
  last_error_code TEXT CHECK (last_error_code IS NULL OR char_length(last_error_code) <= 80),
  report_id       UUID REFERENCES safety_reports(id) ON DELETE CASCADE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_screen_candidates_pending_user
  ON safety_screen_candidates (user_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_safety_screen_candidates_queue
  ON safety_screen_candidates (priority DESC, created_at) WHERE status IN ('pending', 'investigating');
CREATE INDEX IF NOT EXISTS idx_safety_screen_candidates_user ON safety_screen_candidates (user_id);

CREATE INDEX IF NOT EXISTS idx_site_publishes_creator_published
  ON site_publishes (created_by, published_at) WHERE published_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS safety_screen_spend (
  day        DATE PRIMARY KEY,
  spent_usd  NUMERIC(12, 6) NOT NULL DEFAULT 0 CHECK (spent_usd >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
