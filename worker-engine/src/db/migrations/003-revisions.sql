ALTER TABLE runs ADD COLUMN parent_run_id UUID REFERENCES runs(id);
ALTER TABLE runs ADD COLUMN revision_feedback TEXT;

CREATE INDEX idx_runs_parent ON runs(parent_run_id) WHERE parent_run_id IS NOT NULL;
