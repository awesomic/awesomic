
CREATE TABLE project_workspace_repair_operations (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  repair_kind TEXT NOT NULL CHECK (repair_kind IN (
    'path_normalization',
    'case_collision',
    'duplicate_destination',
    'folder_structure',
    'legacy_namespace',
    'tombstone_missing',
    'session_interruption',
    'mixed'
  )),
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('user', 'system')),
  actor_user_id UUID,
  approved_scope_hash TEXT NOT NULL CHECK (approved_scope_hash ~ '^[a-f0-9]{64}$'),
  plan_fingerprint TEXT NOT NULL CHECK (plan_fingerprint ~ '^[a-f0-9]{64}$'),
  precondition_hash TEXT NOT NULL CHECK (precondition_hash ~ '^[a-f0-9]{64}$'),
  access_authority_before_hash TEXT NOT NULL CHECK (access_authority_before_hash ~ '^[a-f0-9]{64}$'),
  access_authority_after_hash TEXT CHECK (
    access_authority_after_hash IS NULL OR access_authority_after_hash ~ '^[a-f0-9]{64}$'
  ),
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN (
    'planned', 'applying', 'applied', 'rolling_back', 'rolled_back', 'failed'
  )),
  planned_entry_count INTEGER NOT NULL CHECK (planned_entry_count >= 0),
  applied_entry_count INTEGER NOT NULL DEFAULT 0 CHECK (applied_entry_count >= 0),
  skipped_entry_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_entry_count >= 0),
  rollout_operation_id UUID,
  error_code TEXT,
  apply_started_at TIMESTAMPTZ,
  applied_at TIMESTAMPTZ,
  rollback_started_at TIMESTAMPTZ,
  rolled_back_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (actor_kind = 'user' AND actor_user_id IS NOT NULL)
    OR (actor_kind = 'system' AND actor_user_id IS NULL)
  ),
  CHECK (
    access_authority_after_hash IS NULL
    OR access_authority_after_hash = access_authority_before_hash
  ),
  CHECK (applied_entry_count + skipped_entry_count <= planned_entry_count)
);

CREATE TABLE project_workspace_repair_entries (
  operation_id UUID NOT NULL REFERENCES project_workspace_repair_operations(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  entity_kind TEXT NOT NULL CHECK (entity_kind IN ('file', 'folder', 'session', 'legacy_task')),
  entity_id UUID NOT NULL,
  action TEXT NOT NULL CHECK (action IN (
    'rename',
    'reparent',
    'restamp',
    'create_folder',
    'tombstone_folder',
    'tombstone_missing',
    'interrupt',
    'namespace_legacy_task'
  )),
  before_descriptor JSONB NOT NULL CHECK (jsonb_typeof(before_descriptor) = 'object'),
  after_descriptor JSONB NOT NULL CHECK (jsonb_typeof(after_descriptor) = 'object'),
  before_hash TEXT NOT NULL CHECK (before_hash ~ '^[a-f0-9]{64}$'),
  after_hash TEXT NOT NULL CHECK (after_hash ~ '^[a-f0-9]{64}$'),
  restore_capability TEXT NOT NULL CHECK (restore_capability IN ('full', 'metadata_only', 'none', 'not_applicable')),
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'applied', 'rolled_back', 'skipped')),
  error_code TEXT,
  applied_at TIMESTAMPTZ,
  rolled_back_at TIMESTAMPTZ,
  skipped_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (operation_id, ordinal),
  CHECK (action <> 'tombstone_missing' OR restore_capability = 'metadata_only')
);

CREATE INDEX idx_project_workspace_repair_operations_project_status
  ON project_workspace_repair_operations (project_id, status, created_at DESC);

CREATE INDEX idx_project_workspace_repair_entries_status
  ON project_workspace_repair_entries (operation_id, status, ordinal);
