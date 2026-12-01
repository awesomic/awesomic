ALTER TABLE credit_topups
  ADD COLUMN IF NOT EXISTS is_personal_budget BOOLEAN NOT NULL DEFAULT false;
