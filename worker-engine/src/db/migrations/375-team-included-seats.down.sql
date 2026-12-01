ALTER TABLE team_agent_subscriptions DROP COLUMN IF EXISTS ends_at;
DROP INDEX IF EXISTS uq_team_member_plans_included_seat;
ALTER TABLE team_member_plans DROP COLUMN IF EXISTS included_seat_id;
DROP TABLE IF EXISTS team_included_seats;
