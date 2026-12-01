
ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS usage_records_cost_usd_source_check;

ALTER TABLE usage_records
  ADD CONSTRAINT usage_records_cost_usd_source_check
  CHECK (cost_usd_source IN ('sdk', 'provider', 'local_estimate', 'fallback_unknown_model', 'anthropic_api'));
