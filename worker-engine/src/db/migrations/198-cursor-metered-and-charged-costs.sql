
ALTER TABLE cursor_usage_events
  ADD COLUMN IF NOT EXISTS metered_cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS charged_cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0;

UPDATE cursor_usage_events
   SET metered_cost_usd = cost_usd
 WHERE metered_cost_usd = 0
   AND cost_usd <> 0;
