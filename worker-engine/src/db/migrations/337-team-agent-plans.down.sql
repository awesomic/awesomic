DROP TABLE IF EXISTS team_plan_changes;

DROP TABLE IF EXISTS team_plan_requests;

DROP TABLE IF EXISTS team_member_plans;

DROP TABLE IF EXISTS team_agent_subscription_lines;

DROP TABLE IF EXISTS team_agent_subscriptions;

ALTER TABLE teams
  DROP COLUMN IF EXISTS plan_per_member;
