
CREATE TABLE IF NOT EXISTS runtime_stripe_webhook_events (
  event_id      TEXT PRIMARY KEY,
  event_type    TEXT NOT NULL,
  processed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_runtime_stripe_webhook_events_processed
  ON runtime_stripe_webhook_events(processed_at);

CREATE TABLE IF NOT EXISTS runtime_team_settings (
  team_id      UUID PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  max_servers  INTEGER NOT NULL DEFAULT 5 CHECK (max_servers >= 0),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DROP TRIGGER IF EXISTS trg_runtime_team_settings_updated_at ON runtime_team_settings;
CREATE TRIGGER trg_runtime_team_settings_updated_at BEFORE UPDATE ON runtime_team_settings
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
