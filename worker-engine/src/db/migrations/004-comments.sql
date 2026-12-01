CREATE TABLE element_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES runs(id),
  step_id TEXT NOT NULL,
  artifact_version INT NOT NULL DEFAULT 1,
  node_id TEXT,                              -- data-node-id of the element
  x FLOAT,                                   -- click coordinate (% of width)
  y FLOAT,                                   -- click coordinate (% of height)
  text TEXT NOT NULL,                        -- comment text
  status TEXT NOT NULL DEFAULT 'open'        -- open | in_progress | resolved
    CHECK (status IN ('open', 'in_progress', 'resolved')),
  author TEXT,                               -- who wrote it
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);

CREATE TABLE comment_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  comment_id UUID NOT NULL REFERENCES element_comments(id),
  run_id UUID REFERENCES runs(id),           -- revision run created for this comment
  assigned_role TEXT NOT NULL,               -- which role should execute
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'queued', 'running', 'done', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX idx_comments_run ON element_comments(run_id);
CREATE INDEX idx_comments_status ON element_comments(status) WHERE status != 'resolved';
CREATE INDEX idx_comment_tasks_comment ON comment_tasks(comment_id);
CREATE INDEX idx_comment_tasks_status ON comment_tasks(status) WHERE status NOT IN ('done', 'failed');
