CREATE TABLE IF NOT EXISTS content_reports (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type     TEXT NOT NULL CHECK (target_type IN ('gallery_item', 'user_profile', 'agent_preview')),
  target_id       UUID NOT NULL,
  target_path     TEXT CHECK (target_path IS NULL OR char_length(target_path) BETWEEN 1 AND 1024),
  target_owner_id UUID REFERENCES users(id) ON DELETE CASCADE,
  reason          TEXT NOT NULL CHECK (reason IN ('spam', 'sexual', 'violence', 'hate', 'copyright', 'other')),
  note            TEXT CHECK (note IS NULL OR char_length(note) <= 500),
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'actioned', 'dismissed')),
  reviewed_by     UUID REFERENCES users(id) ON DELETE CASCADE,
  reviewed_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_content_reports_open_per_reporter
  ON content_reports (reporter_id, target_type, target_id)
  WHERE status = 'open';

CREATE INDEX IF NOT EXISTS idx_content_reports_status_created
  ON content_reports (status, created_at DESC);

ALTER TABLE users ADD COLUMN IF NOT EXISTS ai_training_allowed BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS ai_training_updated_at TIMESTAMPTZ;
