
UPDATE role_configs
SET model = 'claude-opus-4-7', updated_at = NOW()
WHERE model = 'claude-opus-4-6';

ALTER TABLE role_configs
  ALTER COLUMN model SET DEFAULT 'claude-opus-4-7';
