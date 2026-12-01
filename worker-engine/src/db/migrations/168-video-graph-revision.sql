
ALTER TABLE video_projects
  ADD COLUMN graph_revision BIGINT NOT NULL DEFAULT 0;

CREATE TABLE video_graph_mutation_receipts (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  video_project_id    UUID NOT NULL REFERENCES video_projects(id) ON DELETE CASCADE,
  client_mutation_id  UUID NOT NULL,
  request_hash        TEXT NOT NULL,
  base_revision       BIGINT NOT NULL,
  result_revision     BIGINT NOT NULL,
  response            JSONB NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (video_project_id, client_mutation_id)
);

CREATE INDEX idx_video_graph_mutation_receipts_project_created
  ON video_graph_mutation_receipts (video_project_id, created_at DESC);
