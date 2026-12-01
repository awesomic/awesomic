CREATE TABLE project_workspace_rollout_state (
  project_id UUID PRIMARY KEY
    REFERENCES projects(id) ON DELETE CASCADE,
  operation_id UUID NOT NULL,
  cohort_key TEXT NOT NULL DEFAULT 'manual'
    CHECK (char_length(cohort_key) BETWEEN 1 AND 48 AND cohort_key ~ '^[a-z0-9][a-z0-9_-]*$'),
  state TEXT NOT NULL
    CHECK (state IN ('quiescing', 'quiesced', 'applying', 'applied', 'enabled', 'rolled_back', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  quiesce_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  quiesced_at TIMESTAMPTZ,
  apply_started_at TIMESTAMPTZ,
  applied_at TIMESTAMPTZ,
  enabled_at TIMESTAMPTZ,
  rolled_back_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  error_code TEXT
    CHECK (error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  report_fingerprint TEXT
    CHECK (report_fingerprint IS NULL OR report_fingerprint ~ '^[a-f0-9]{64}$'),
  CHECK ((state = 'failed') = (error_code IS NOT NULL))
);

CREATE TABLE project_workspace_rollout_events (
  id BIGSERIAL PRIMARY KEY,
  project_id UUID NOT NULL
    REFERENCES projects(id) ON DELETE CASCADE,
  operation_id UUID NOT NULL,
  cohort_key TEXT NOT NULL
    CHECK (char_length(cohort_key) BETWEEN 1 AND 48 AND cohort_key ~ '^[a-z0-9][a-z0-9_-]*$'),
  from_state TEXT
    CHECK (from_state IS NULL OR from_state IN ('quiescing', 'quiesced', 'applying', 'applied', 'enabled', 'rolled_back', 'failed')),
  to_state TEXT NOT NULL
    CHECK (to_state IN ('quiescing', 'quiesced', 'applying', 'applied', 'enabled', 'rolled_back', 'failed')),
  error_code TEXT
    CHECK (error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  report_fingerprint TEXT
    CHECK (report_fingerprint IS NULL OR report_fingerprint ~ '^[a-f0-9]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_project_workspace_rollout_events_project_operation
  ON project_workspace_rollout_events (project_id, operation_id, id);
