
ALTER TABLE teams
  ADD COLUMN IF NOT EXISTS max_usage_per_user_monthly_usd NUMERIC(10, 2)
  CHECK (max_usage_per_user_monthly_usd IS NULL OR max_usage_per_user_monthly_usd > 0);
