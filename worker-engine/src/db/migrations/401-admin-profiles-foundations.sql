
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS activated_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS activation_kind TEXT NULL
    CONSTRAINT users_activation_kind_check CHECK (activation_kind IN ('agent_run', 'talent_task')),
  ADD COLUMN IF NOT EXISTS activation_source TEXT NULL
    CONSTRAINT users_activation_source_check CHECK (activation_source IN ('live', 'backfill')),
  ADD COLUMN IF NOT EXISTS is_test_account BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ NULL;

CREATE INDEX IF NOT EXISTS idx_users_team ON users (team_id) WHERE team_id IS NOT NULL;

CREATE OR REPLACE FUNCTION users_set_email_verified_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.email_verified IS TRUE AND (TG_OP = 'INSERT' OR OLD.email_verified IS NOT TRUE) THEN
    NEW.email_verified_at := COALESCE(NEW.email_verified_at, now());
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS users_email_verified_at_trg ON users;
CREATE TRIGGER users_email_verified_at_trg
  BEFORE INSERT OR UPDATE OF email_verified ON users
  FOR EACH ROW EXECUTE FUNCTION users_set_email_verified_at();

CREATE TABLE IF NOT EXISTS user_actions (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CONSTRAINT user_actions_kind_check CHECK (kind IN ('settings_changed', 'talent_reply')),
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS user_actions_user_at_idx ON user_actions (user_id, at DESC);
CREATE INDEX IF NOT EXISTS user_actions_at_idx ON user_actions (at);

CREATE TABLE IF NOT EXISTS admin_account_facts (
  subject_type TEXT NOT NULL CONSTRAINT admin_account_facts_subject_type_check CHECK (subject_type IN ('user', 'team')),
  subject_id UUID NOT NULL,
  plans JSONB NOT NULL,
  sources JSONB NULL,
  fetched_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (subject_type, subject_id)
);
