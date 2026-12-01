DROP TABLE IF EXISTS native_push_tokens;
DROP INDEX IF EXISTS push_deliveries_decision_unique;
DELETE FROM push_deliveries
 WHERE endpoint_hash IS NULL AND outcome IN ('attempting', 'sent', 'failed');
ALTER TABLE push_deliveries DROP CONSTRAINT IF EXISTS push_deliveries_cardinality_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_cardinality_check CHECK (
  (endpoint_hash IS NULL AND outcome IN ('suppressed_read', 'suppressed_prefs', 'suppressed_rate')) OR
  (endpoint_hash IS NOT NULL AND outcome IN ('attempting', 'sent', 'failed', 'expired'))
);
ALTER TABLE push_deliveries DROP CONSTRAINT IF EXISTS push_deliveries_outcome_metadata_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_outcome_metadata_check CHECK ((
  (outcome = 'attempting' AND status_code IS NULL AND error_category IS NULL) OR
  (outcome = 'sent' AND status_code IS NOT NULL AND status_code BETWEEN 200 AND 299 AND error_category IS NULL) OR
  (outcome IN ('suppressed_read', 'suppressed_prefs', 'suppressed_rate') AND status_code IS NULL AND error_category IS NULL) OR
  (outcome = 'expired' AND status_code IS NOT NULL AND error_category IS NOT NULL AND status_code IN (404, 410) AND error_category = 'http_' || status_code::text) OR
  (outcome = 'failed' AND ((status_code IS NULL AND error_category IS NOT NULL AND error_category IN ('timeout', 'network_error', 'subscription_changed')) OR (status_code IS NOT NULL AND error_category IS NOT NULL AND (status_code < 200 OR status_code > 299) AND status_code NOT IN (404, 410) AND error_category = 'http_' || status_code::text)))
) IS TRUE);
CREATE UNIQUE INDEX push_deliveries_decision_unique
  ON push_deliveries(user_id, task_id, transition_key)
  WHERE endpoint_hash IS NULL;
