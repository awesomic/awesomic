
CREATE TABLE consistency_assets (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id             UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  slug                TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN (
    'draft','ready','published','archived','failed'
  )),
  is_default          BOOLEAN NOT NULL DEFAULT false,
  current_version_id  UUID,
  source_run_id       UUID REFERENCES runs(id) ON DELETE SET NULL,
  created_by          UUID REFERENCES users(id) ON DELETE SET NULL,
  metadata            JSONB NOT NULL DEFAULT '{}'::jsonb,
  deleted_at          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX consistency_assets_team_idx ON consistency_assets(team_id);
CREATE UNIQUE INDEX consistency_assets_team_slug_uniq
  ON consistency_assets(team_id, slug)
  WHERE deleted_at IS NULL;

CREATE TABLE consistency_asset_versions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id            UUID NOT NULL REFERENCES consistency_assets(id) ON DELETE CASCADE,
  version_number      INT  NOT NULL,
  design_md_file_id   UUID REFERENCES project_files(id) ON DELETE SET NULL,
  manifest_file_id    UUID REFERENCES project_files(id) ON DELETE SET NULL,
  bundle_folder_id    UUID REFERENCES project_folders(id) ON DELETE SET NULL,
  manifest            JSONB NOT NULL DEFAULT '{}'::jsonb,
  checksum_sha256     TEXT,
  created_by          UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (asset_id, version_number)
);

ALTER TABLE consistency_assets
  ADD CONSTRAINT consistency_assets_current_version_fk
  FOREIGN KEY (current_version_id)
  REFERENCES consistency_asset_versions(id)
  ON DELETE SET NULL;

CREATE TABLE run_consistency_assets (
  run_id            UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  asset_id          UUID NOT NULL REFERENCES consistency_assets(id) ON DELETE CASCADE,
  asset_version_id  UUID NOT NULL REFERENCES consistency_asset_versions(id) ON DELETE RESTRICT,
  purpose           TEXT NOT NULL CHECK (purpose IN (
    'prompt_context','reference','generated_from'
  )),
  selected_by       UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, asset_version_id, purpose)
);

CREATE INDEX run_consistency_assets_asset_idx
  ON run_consistency_assets(asset_id);
CREATE INDEX run_consistency_assets_version_idx
  ON run_consistency_assets(asset_version_id);
