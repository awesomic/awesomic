DROP TABLE IF EXISTS app_interest;
ALTER TABLE app_catalog DROP CONSTRAINT IF EXISTS app_catalog_connectable_reason;
ALTER TABLE app_catalog
  DROP COLUMN IF EXISTS synced_at,
  DROP COLUMN IF EXISTS auth_scheme,
  DROP COLUMN IF EXISTS unavailable_reason,
  DROP COLUMN IF EXISTS connectable,
  DROP COLUMN IF EXISTS trust,
  DROP COLUMN IF EXISTS usage_rank,
  DROP COLUMN IF EXISTS tools_count,
  DROP COLUMN IF EXISTS categories,
  DROP COLUMN IF EXISTS description;
