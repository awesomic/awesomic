
CREATE TABLE video_projects (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id                  UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  created_by               UUID REFERENCES users(id) ON DELETE SET NULL,
  title                    TEXT NOT NULL DEFAULT 'Untitled Video',
  platform                 TEXT NOT NULL DEFAULT 'universal',
  aspect_ratio             TEXT NOT NULL DEFAULT '9:16',
  duration_target_seconds  INTEGER NOT NULL DEFAULT 15,
  objective                TEXT,
  brand_notes              TEXT,
  final_export_asset_id    UUID,
  status                   TEXT NOT NULL DEFAULT 'draft'
                           CHECK (status IN ('draft', 'exporting', 'ready')),
  schema_version           INTEGER NOT NULL DEFAULT 1,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_video_projects_updated_at BEFORE UPDATE ON video_projects
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE INDEX idx_video_projects_team_id ON video_projects (team_id);

CREATE TABLE video_graph_nodes (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  video_project_id  UUID NOT NULL REFERENCES video_projects(id) ON DELETE CASCADE,
  node_type         TEXT NOT NULL
                    CHECK (node_type IN (
                      'text_input', 'image_input', 'image_generation',
                      'video_generation', 'clip_sequence'
                    )),
  position          JSONB NOT NULL DEFAULT '{}'::jsonb,
  config            JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_video_graph_nodes_updated_at BEFORE UPDATE ON video_graph_nodes
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE INDEX idx_video_graph_nodes_video_project_id
  ON video_graph_nodes (video_project_id);

CREATE TABLE video_graph_edges (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  video_project_id  UUID NOT NULL REFERENCES video_projects(id) ON DELETE CASCADE,
  source_node_id    UUID NOT NULL REFERENCES video_graph_nodes(id) ON DELETE CASCADE,
  source_handle     TEXT NOT NULL,
  target_node_id    UUID NOT NULL REFERENCES video_graph_nodes(id) ON DELETE CASCADE,
  target_handle     TEXT NOT NULL,
  UNIQUE (source_node_id, source_handle, target_node_id, target_handle)
);

CREATE INDEX idx_video_graph_edges_video_project_id
  ON video_graph_edges (video_project_id);

CREATE TABLE video_assets (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  video_project_id  UUID NOT NULL REFERENCES video_projects(id) ON DELETE CASCADE,
  node_id           UUID REFERENCES video_graph_nodes(id) ON DELETE SET NULL,
  kind              TEXT NOT NULL
                    CHECK (kind IN (
                      'uploaded_image', 'generated_image',
                      'generated_clip', 'final_export'
                    )),
  variant_group_id  UUID,
  storage_path      TEXT NOT NULL,
  mime_type         TEXT NOT NULL,
  size_bytes        BIGINT NOT NULL,
  width             INTEGER,
  height            INTEGER,
  duration_seconds  NUMERIC,
  metadata          JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_video_assets_video_project_id
  ON video_assets (video_project_id);

ALTER TABLE video_projects
  ADD CONSTRAINT video_projects_final_export_asset_id_fkey
  FOREIGN KEY (final_export_asset_id)
  REFERENCES video_assets(id) ON DELETE SET NULL;

CREATE TABLE video_generation_jobs (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  video_project_id  UUID NOT NULL REFERENCES video_projects(id) ON DELETE CASCADE,
  node_id           UUID REFERENCES video_graph_nodes(id) ON DELETE SET NULL,
  job_type          TEXT NOT NULL
                    CHECK (job_type IN ('image', 'video', 'export')),
  status            TEXT NOT NULL DEFAULT 'queued'
                    CHECK (status IN (
                      'queued', 'running', 'polling',
                      'completed', 'failed', 'cancelled'
                    )),
  provider_job_id   TEXT,
  model             TEXT,
  cost_usd          NUMERIC(10, 6),
  input             JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_asset_id   UUID REFERENCES video_assets(id) ON DELETE SET NULL,
  error             TEXT,
  attempts          INTEGER NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_video_generation_jobs_updated_at BEFORE UPDATE ON video_generation_jobs
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE INDEX idx_video_generation_jobs_video_project_id
  ON video_generation_jobs (video_project_id);

CREATE INDEX idx_video_generation_jobs_status
  ON video_generation_jobs (status);

CREATE UNIQUE INDEX idx_video_generation_jobs_one_inflight_per_node
  ON video_generation_jobs (node_id)
  WHERE status IN ('queued', 'running', 'polling');

CREATE UNIQUE INDEX idx_video_generation_jobs_one_inflight_export
  ON video_generation_jobs (video_project_id)
  WHERE job_type = 'export' AND status IN ('queued', 'running', 'polling');
