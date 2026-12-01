CREATE TABLE IF NOT EXISTS agent_turn_bridge_diagnoses (
  session_id UUID NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  turn_id UUID NOT NULL,
  support_id TEXT NOT NULL,
  diagnosis_version INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  primary_recorded_at TIMESTAMPTZ,
  direction TEXT,
  phase TEXT,
  reason TEXT,
  selected_files BIGINT,
  selected_bytes BIGINT,
  failed_paths BIGINT,
  limit_max_files BIGINT,
  limit_max_bytes BIGINT,
  limit_max_file_bytes BIGINT,
  limit_enumeration_timeout_ms BIGINT,

  secondary_action TEXT,
  secondary_first_at TIMESTAMPTZ,
  secondary_count INTEGER NOT NULL DEFAULT 0,

  PRIMARY KEY (session_id, turn_id),

  CONSTRAINT agent_turn_bridge_diagnoses_support_id_check
    CHECK (support_id ~ '^[0-9a-f]{16}$'),
  CONSTRAINT agent_turn_bridge_diagnoses_version_check
    CHECK (diagnosis_version >= 1),
  CONSTRAINT agent_turn_bridge_diagnoses_primary_complete_check
    CHECK (
      (primary_recorded_at IS NULL AND direction IS NULL AND phase IS NULL AND reason IS NULL)
      OR (primary_recorded_at IS NOT NULL AND direction IS NOT NULL AND phase IS NOT NULL AND reason IS NOT NULL)
    ),
  CONSTRAINT agent_turn_bridge_diagnoses_direction_check
    CHECK (direction IS NULL OR direction IN ('push', 'pull')),
  CONSTRAINT agent_turn_bridge_diagnoses_phase_check
    CHECK (
      phase IS NULL
      OR phase IN (
        'host_context_enumeration',
        'sandbox_context_write',
        'sandbox_context_archive',
        'host_context_apply',
        'unclassified'
      )
    ),
  CONSTRAINT agent_turn_bridge_diagnoses_reason_check
    CHECK (
      reason IS NULL
      OR reason IN (
        'host_enumeration_incomplete',
        'host_path_unreadable',
        'sandbox_write_failed',
        'sandbox_selection_incomplete',
        'host_apply_failed',
        'host_apply_rollback_failed',
        'unclassified'
      )
    ),
  CONSTRAINT agent_turn_bridge_diagnoses_counts_bounded_check
    CHECK (
      COALESCE(selected_files, 0) BETWEEN 0 AND 1000000000
      AND COALESCE(selected_bytes, 0) BETWEEN 0 AND 1000000000
      AND COALESCE(failed_paths, 0) BETWEEN 0 AND 1000000000
      AND COALESCE(limit_max_files, 0) BETWEEN 0 AND 1000000000
      AND COALESCE(limit_max_bytes, 0) BETWEEN 0 AND 1000000000
      AND COALESCE(limit_max_file_bytes, 0) BETWEEN 0 AND 1000000000
      AND COALESCE(limit_enumeration_timeout_ms, 0) BETWEEN 0 AND 1000000000
    ),
  CONSTRAINT agent_turn_bridge_diagnoses_secondary_action_check
    CHECK (secondary_action IS NULL OR secondary_action IN ('provider_replay_refused')),
  CONSTRAINT agent_turn_bridge_diagnoses_secondary_bounded_check
    CHECK (
      secondary_count BETWEEN 0 AND 1000
      AND ((secondary_action IS NULL) = (secondary_first_at IS NULL))
      AND ((secondary_action IS NULL) = (secondary_count = 0))
    )
);

CREATE INDEX IF NOT EXISTS agent_turn_bridge_diagnoses_created_idx
  ON agent_turn_bridge_diagnoses (created_at DESC);
