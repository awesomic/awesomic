DROP INDEX IF EXISTS idx_usage_records_token_message_attempt;
CREATE UNIQUE INDEX idx_usage_records_token_message_attempt
  ON usage_records (
    (raw_usage_json->>'message_id'),
    (raw_usage_json->>'attempt_index'),
    (raw_usage_json->>'occurrence_key')
  )
  WHERE type = 'token'
    AND raw_usage_json ? 'message_id'
    AND raw_usage_json ? 'attempt_index'
    AND raw_usage_json ? 'occurrence_key';
