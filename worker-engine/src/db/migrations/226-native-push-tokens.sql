DROP INDEX push_deliveries_decision_unique;
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_cardinality_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_cardinality_check CHECK (
  (endpoint_hash IS NULL AND outcome IN ('attempting', 'sent', 'failed', 'suppressed_read', 'suppressed_prefs', 'suppressed_rate')) OR
  (endpoint_hash IS NOT NULL AND outcome IN ('attempting', 'sent', 'failed', 'expired'))
);
CREATE UNIQUE INDEX push_deliveries_decision_unique
  ON push_deliveries(user_id, task_id, transition_key)
  WHERE endpoint_hash IS NULL;
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_outcome_metadata_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_outcome_metadata_check CHECK ((
  (endpoint_hash IS NULL AND status_code IS NULL AND error_category IS NULL) OR
  (endpoint_hash IS NOT NULL AND ((outcome = 'attempting' AND status_code IS NULL AND error_category IS NULL) OR (outcome = 'sent' AND status_code IS NOT NULL AND status_code BETWEEN 200 AND 299 AND error_category IS NULL) OR (outcome = 'expired' AND status_code IN (404, 410) AND error_category = 'http_' || status_code::text) OR (outcome = 'failed' AND ((status_code IS NULL AND error_category IN ('timeout', 'network_error', 'subscription_changed')) OR (status_code IS NOT NULL AND error_category = 'http_' || status_code::text)))))
) IS TRUE);

CREATE TABLE native_push_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  hide_preview BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT native_push_tokens_token_unique UNIQUE (token)
);

CREATE INDEX idx_native_push_tokens_user_eviction
  ON native_push_tokens(user_id, last_used_at ASC, created_at ASC, id ASC);
