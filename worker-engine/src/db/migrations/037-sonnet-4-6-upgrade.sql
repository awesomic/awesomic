
UPDATE role_configs
SET model = 'claude-sonnet-4-6', updated_at = NOW()
WHERE model IN ('claude-sonnet-4-5', 'claude-sonnet-4-5-20250929');
