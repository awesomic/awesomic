ALTER TABLE team_agent_subscriptions
  ADD COLUMN has_active_talent_plan BOOLEAN NOT NULL DEFAULT false;
