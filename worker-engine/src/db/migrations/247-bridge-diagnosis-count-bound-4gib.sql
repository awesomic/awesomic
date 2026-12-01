ALTER TABLE agent_turn_bridge_diagnoses
  DROP CONSTRAINT IF EXISTS agent_turn_bridge_diagnoses_counts_bounded_check;

ALTER TABLE agent_turn_bridge_diagnoses
  ADD CONSTRAINT agent_turn_bridge_diagnoses_counts_bounded_check
  CHECK (
    COALESCE(selected_files, 0) BETWEEN 0 AND 4294967296
    AND COALESCE(selected_bytes, 0) BETWEEN 0 AND 4294967296
    AND COALESCE(failed_paths, 0) BETWEEN 0 AND 4294967296
    AND COALESCE(limit_max_files, 0) BETWEEN 0 AND 4294967296
    AND COALESCE(limit_max_bytes, 0) BETWEEN 0 AND 4294967296
    AND COALESCE(limit_max_file_bytes, 0) BETWEEN 0 AND 4294967296
    AND COALESCE(limit_enumeration_timeout_ms, 0) BETWEEN 0 AND 4294967296
  );
