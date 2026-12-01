ALTER TABLE credit_topups
  ADD COLUMN granted_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN reason TEXT;
