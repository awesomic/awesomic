ALTER TABLE cursor_usage_events
  DROP COLUMN IF EXISTS charged_cost_usd,
  DROP COLUMN IF EXISTS metered_cost_usd;
