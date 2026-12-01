
DROP INDEX IF EXISTS idx_usage_records_generation_idempotency;
CREATE UNIQUE INDEX idx_usage_records_generation_idempotency
  ON usage_records (idempotency_key)
  WHERE type IN ('image_gen', 'video_gen') AND idempotency_key IS NOT NULL;
