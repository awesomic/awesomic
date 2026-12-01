ALTER TABLE provider_auth_selections
  DROP CONSTRAINT IF EXISTS provider_auth_selections_materialization_runtime_kind_check,
  ADD CONSTRAINT provider_auth_selections_materialization_runtime_kind_check
    CHECK (
      materialization_runtime_kind IS NULL
      OR materialization_runtime_kind IN ('host', 'vercel', 'digitalocean', 'cloud_runner')
    );
