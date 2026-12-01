ALTER TABLE teams
  ADD COLUMN allowed_agent_models TEXT[];

ALTER TABLE teams
  ADD CONSTRAINT teams_allowed_agent_models_check
  CHECK (
    allowed_agent_models IS NULL
    OR (
      cardinality(allowed_agent_models) BETWEEN 1 AND 64
      AND array_position(allowed_agent_models, NULL) IS NULL
    )
  );
