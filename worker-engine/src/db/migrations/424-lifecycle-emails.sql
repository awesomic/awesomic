
CREATE TABLE IF NOT EXISTS lifecycle_email_sends (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  journey TEXT NOT NULL,
  step TEXT NOT NULL,
  ref_id UUID NULL,
  status TEXT NOT NULL CHECK (status IN ('sent', 'dry_run')),
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS lifecycle_email_sends_step_uidx
  ON lifecycle_email_sends (user_id, journey, step, COALESCE(ref_id, '00000000-0000-0000-0000-000000000000'::uuid));

CREATE INDEX IF NOT EXISTS lifecycle_email_sends_user_sent_idx
  ON lifecycle_email_sends (user_id, sent_at DESC);

CREATE INDEX IF NOT EXISTS lifecycle_email_sends_sent_at_idx
  ON lifecycle_email_sends (sent_at DESC);

ALTER TABLE users ADD COLUMN IF NOT EXISTS lifecycle_email_opted_out_at TIMESTAMPTZ NULL;

CREATE TABLE IF NOT EXISTS lifecycle_email_settings (
  id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  mode TEXT NOT NULL DEFAULT 'dry_run' CHECK (mode IN ('off', 'dry_run', 'live')),
  live_since TIMESTAMPTZ NULL,
  updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO lifecycle_email_settings (id, mode) VALUES (true, 'dry_run') ON CONFLICT (id) DO NOTHING;
