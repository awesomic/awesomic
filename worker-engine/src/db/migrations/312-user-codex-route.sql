ALTER TABLE users
  ADD COLUMN IF NOT EXISTS codex_route TEXT NOT NULL DEFAULT 'standard'
    CHECK (codex_route IN ('standard'));
