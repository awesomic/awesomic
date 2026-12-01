ALTER TABLE scheduled_run_executions
  ADD COLUMN route_decision JSONB;

COMMENT ON COLUMN scheduled_run_executions.route_decision IS
  'RouteDecisionV1 copied from the schedule when this fire was reserved. NULL = reserved before the per-execution snapshot existed, or a legacy schedule with no decision. Never recomputed, never re-read from the schedule.';
