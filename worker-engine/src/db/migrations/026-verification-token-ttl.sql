ALTER TABLE users ADD COLUMN IF NOT EXISTS verification_token_created_at TIMESTAMPTZ;
