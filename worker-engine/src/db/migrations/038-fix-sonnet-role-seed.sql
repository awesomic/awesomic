
UPDATE role_configs
SET model = 'claude-sonnet-4-6', updated_at = NOW()
WHERE slug IN ('researcher', 'ux_designer', 'copywriter', 'seo_specialist', 'marketer')
  AND model = 'claude-opus-4-7';
