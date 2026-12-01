
ALTER TABLE usage_records
  ADD COLUMN cache_creation_input_tokens BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN cache_read_input_tokens     BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN cost_usd_source             TEXT   NOT NULL DEFAULT 'local_estimate'
    CHECK (cost_usd_source IN ('sdk', 'local_estimate', 'anthropic_api')),
  ADD COLUMN reconciled_at               TIMESTAMPTZ,
  ADD COLUMN raw_usage_json              JSONB;

CREATE INDEX idx_usage_records_source ON usage_records(cost_usd_source);
CREATE INDEX idx_usage_records_unreconciled ON usage_records(recorded_at) WHERE reconciled_at IS NULL;
