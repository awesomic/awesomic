
CREATE TABLE IF NOT EXISTS task_preview_screenshots (
  task_id UUID PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  agent_session_id UUID REFERENCES agent_sessions(id) ON DELETE SET NULL,
  source_path TEXT NOT NULL,
  thumbnail_url TEXT,
  status TEXT NOT NULL DEFAULT 'failed'
    CHECK (status IN ('ready', 'blank', 'failed')),
  captured_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  source TEXT NOT NULL DEFAULT 'screenshot'
    CHECK (source IN ('screenshot', 'collage', 'generated')),
  source_content_hash TEXT NOT NULL,
  content_kinds TEXT[] NOT NULL DEFAULT '{}'::text[]
    CHECK (content_kinds <@ ARRAY['html', 'image', 'markdown', 'data', 'pdf', 'video', 'code']::text[]),
  last_good_thumbnail_url TEXT
);

CREATE INDEX IF NOT EXISTS idx_project_files_preview_source_path
  ON project_files (project_id, (metadata ->> 'source_path'), id)
  WHERE (metadata ->> 'source_path') IS NOT NULL;
