
UPDATE role_configs
SET model = 'claude-sonnet-4-6',
    effort = 'low',
    max_tokens = 3000,
    updated_at = NOW()
WHERE slug = 'style_planner';
