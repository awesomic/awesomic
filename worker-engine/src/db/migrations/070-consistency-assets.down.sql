DROP INDEX IF EXISTS run_consistency_assets_version_idx;
DROP INDEX IF EXISTS run_consistency_assets_asset_idx;
DROP TABLE IF EXISTS run_consistency_assets;

ALTER TABLE IF EXISTS consistency_assets
  DROP CONSTRAINT IF EXISTS consistency_assets_current_version_fk;

DROP TABLE IF EXISTS consistency_asset_versions;

DROP INDEX IF EXISTS consistency_assets_team_slug_uniq;
DROP INDEX IF EXISTS consistency_assets_team_idx;
DROP TABLE IF EXISTS consistency_assets;
