
ALTER TABLE IF EXISTS video_projects
  DROP CONSTRAINT IF EXISTS video_projects_final_export_asset_id_fkey;

DROP TABLE IF EXISTS video_generation_jobs;
DROP TABLE IF EXISTS video_assets;
DROP TABLE IF EXISTS video_graph_edges;
DROP TABLE IF EXISTS video_graph_nodes;
DROP TABLE IF EXISTS video_projects;
