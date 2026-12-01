UPDATE agent_turn_bridge_diagnoses
   SET selected_files = LEAST(selected_files, 1000000000),
       selected_bytes = LEAST(selected_bytes, 1000000000),
       failed_paths = LEAST(failed_paths, 1000000000),
       limit_max_files = LEAST(limit_max_files, 1000000000),
       limit_max_bytes = LEAST(limit_max_bytes, 1000000000),
       limit_max_file_bytes = LEAST(limit_max_file_bytes, 1000000000),
       limit_enumeration_timeout_ms = LEAST(limit_enumeration_timeout_ms, 1000000000)
 WHERE COALESCE(selected_files, 0) > 1000000000
    OR COALESCE(selected_bytes, 0) > 1000000000
    OR COALESCE(failed_paths, 0) > 1000000000
    OR COALESCE(limit_max_files, 0) > 1000000000
    OR COALESCE(limit_max_bytes, 0) > 1000000000
    OR COALESCE(limit_max_file_bytes, 0) > 1000000000
    OR COALESCE(limit_enumeration_timeout_ms, 0) > 1000000000;

ALTER TABLE agent_turn_bridge_diagnoses
  DROP CONSTRAINT IF EXISTS agent_turn_bridge_diagnoses_counts_bounded_check;

ALTER TABLE agent_turn_bridge_diagnoses
  ADD CONSTRAINT agent_turn_bridge_diagnoses_counts_bounded_check
  CHECK (
    COALESCE(selected_files, 0) BETWEEN 0 AND 1000000000
    AND COALESCE(selected_bytes, 0) BETWEEN 0 AND 1000000000
    AND COALESCE(failed_paths, 0) BETWEEN 0 AND 1000000000
    AND COALESCE(limit_max_files, 0) BETWEEN 0 AND 1000000000
    AND COALESCE(limit_max_bytes, 0) BETWEEN 0 AND 1000000000
    AND COALESCE(limit_max_file_bytes, 0) BETWEEN 0 AND 1000000000
    AND COALESCE(limit_enumeration_timeout_ms, 0) BETWEEN 0 AND 1000000000
  );
