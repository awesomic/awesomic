ALTER TABLE memberships
  ADD COLUMN allowed_agent_models TEXT[];

ALTER TABLE memberships
  ADD CONSTRAINT memberships_allowed_agent_models_check
  CHECK (
    allowed_agent_models IS NULL
    OR (
      cardinality(allowed_agent_models) BETWEEN 1 AND 64
      AND array_position(allowed_agent_models, NULL) IS NULL
    )
  );
