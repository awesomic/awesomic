DROP TABLE IF EXISTS video_graph_mutation_receipts;

ALTER TABLE video_projects
  DROP COLUMN IF EXISTS graph_revision;
