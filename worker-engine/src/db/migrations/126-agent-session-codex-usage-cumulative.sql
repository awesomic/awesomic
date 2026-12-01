ALTER TABLE agent_sessions
  ADD COLUMN IF NOT EXISTS codex_usage_cumulative JSONB;

UPDATE agent_sessions s
SET codex_usage_cumulative = jsonb_build_object(
      'providerSessionId', s.provider_session_id,
      'inputTokens', COALESCE(u.input_tokens, 0),
      'outputTokens', COALESCE(u.output_tokens, 0),
      'cacheReadInputTokens', COALESCE(u.cache_read_input_tokens, 0),
      'cacheCreationInputTokens', COALESCE(u.cache_creation_input_tokens, 0)
    )
FROM (
  SELECT DISTINCT ON (session_id)
         session_id, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens
    FROM usage_records
   WHERE session_id IS NOT NULL
     AND type = 'token'
     AND (model ILIKE 'gpt-%' OR model ILIKE 'codex-%' OR model ~ '^o[0-9]')
   ORDER BY session_id, recorded_at DESC
) u
WHERE u.session_id = s.id
  AND s.provider = 'codex'
  AND s.status <> 'archived'
  AND s.provider_session_id IS NOT NULL;
