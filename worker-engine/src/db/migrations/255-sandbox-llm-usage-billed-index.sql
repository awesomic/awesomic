CREATE INDEX IF NOT EXISTS idx_sandbox_llm_usage_billed_usage_record
  ON sandbox_llm_usage (billed_usage_record_id)
  WHERE billed_usage_record_id IS NOT NULL;
