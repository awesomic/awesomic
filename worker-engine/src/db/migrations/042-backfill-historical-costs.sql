
UPDATE usage_records
SET cost_usd = CASE
  WHEN model LIKE 'claude-opus-4-7%' OR model LIKE 'claude-opus-4-6%' OR model LIKE 'claude-opus-4-5%' THEN
    (input_tokens::float / 1e6 * 5) + (output_tokens::float / 1e6 * 25)

  WHEN model LIKE 'claude-opus-4-1%' OR model = 'claude-opus-4' THEN
    (input_tokens::float / 1e6 * 15) + (output_tokens::float / 1e6 * 75)

  WHEN model LIKE 'claude-sonnet-4%' OR model LIKE 'claude-sonnet-3%' THEN
    (input_tokens::float / 1e6 * 3) + (output_tokens::float / 1e6 * 15)

  WHEN model LIKE 'claude-haiku-4-5%' THEN
    (input_tokens::float / 1e6 * 1) + (output_tokens::float / 1e6 * 5)

  WHEN model LIKE 'claude-haiku-3-5%' THEN
    (input_tokens::float / 1e6 * 0.80) + (output_tokens::float / 1e6 * 4)

  ELSE cost_usd
END
WHERE type = 'token' AND cost_usd_source = 'local_estimate';
