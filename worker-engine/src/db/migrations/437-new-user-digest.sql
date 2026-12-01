
CREATE TABLE IF NOT EXISTS new_user_digest_settings (
  id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  enabled BOOLEAN NOT NULL DEFAULT false,
  staff_personal_emails TEXT[] NOT NULL DEFAULT '{}',
  live_since TIMESTAMPTZ NULL,
  last_slot_at TIMESTAMPTZ NULL,
  last_run_at TIMESTAMPTZ NULL,
  last_success_at TIMESTAMPTZ NULL,
  last_run_outcome TEXT NULL CHECK (last_run_outcome IN ('posted', 'nothing_new', 'failed')),
  last_run_error TEXT NULL,
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  failure_notice_at TIMESTAMPTZ NULL,
  updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO new_user_digest_settings (id) VALUES (true) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS new_user_digest_people (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  outcome TEXT NOT NULL CHECK (outcome IN ('posted', 'excluded')),
  reason TEXT NULL CHECK (reason IN (
    'staff', 'test_account', 'staff_personal_email', 'talent', 'internal', 'disabled',
    'paid_plan', 'marketplace_company_paid', 'existing_marketplace_client', 'colleague_of_paid_client'
  )),
  run_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((outcome = 'excluded') = (reason IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS new_user_digest_people_run_at_idx ON new_user_digest_people (run_at DESC);
