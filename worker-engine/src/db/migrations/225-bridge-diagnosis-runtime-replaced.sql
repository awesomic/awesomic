ALTER TABLE agent_turn_bridge_diagnoses
  DROP CONSTRAINT IF EXISTS agent_turn_bridge_diagnoses_phase_check;

ALTER TABLE agent_turn_bridge_diagnoses
  ADD CONSTRAINT agent_turn_bridge_diagnoses_phase_check
  CHECK (
    phase IS NULL
    OR phase IN (
      'host_context_enumeration',
      'sandbox_context_write',
      'sandbox_context_archive',
      'host_context_apply',
      'sandbox_runtime_reached',
      'unclassified'
    )
  );

ALTER TABLE agent_turn_bridge_diagnoses
  DROP CONSTRAINT IF EXISTS agent_turn_bridge_diagnoses_reason_check;

ALTER TABLE agent_turn_bridge_diagnoses
  ADD CONSTRAINT agent_turn_bridge_diagnoses_reason_check
  CHECK (
    reason IS NULL
    OR reason IN (
      'host_enumeration_incomplete',
      'host_path_unreadable',
      'sandbox_write_failed',
      'sandbox_selection_incomplete',
      'host_apply_failed',
      'host_apply_rollback_failed',
      'sandbox_runtime_replaced',
      'unclassified'
    )
  );
