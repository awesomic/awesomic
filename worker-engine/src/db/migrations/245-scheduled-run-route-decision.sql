ALTER TABLE scheduled_runs
  ADD COLUMN route_decision JSONB;

COMMENT ON COLUMN scheduled_runs.route_decision IS
  'Immutable RouteDecisionV1 captured when the schedule was created or its model selection changed. NULL = legacy row created before the routing contract. Never recomputed at execution time.';
