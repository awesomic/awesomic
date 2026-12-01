
CREATE TABLE consistency_profile_facts (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id   UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  scope        TEXT NOT NULL CHECK (scope IN ('project','team')),
  category     TEXT NOT NULL CHECK (category IN (
    'brand','product','voice','visual','workflow','negative_constraint'
  )),
  fact         TEXT NOT NULL,
  source_refs  JSONB NOT NULL DEFAULT '[]'::jsonb,
  confidence   REAL,
  status       TEXT NOT NULL CHECK (status IN (
    'proposed','active','rejected','superseded'
  )),
  proposed_by  TEXT NOT NULL CHECK (proposed_by IN ('user','agent')),
  reviewed_by  UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX consistency_profile_facts_project_idx
  ON consistency_profile_facts(project_id, status);
