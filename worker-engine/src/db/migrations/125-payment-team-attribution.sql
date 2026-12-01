
ALTER TABLE subscription_payments ADD COLUMN IF NOT EXISTS team_id UUID REFERENCES teams(id) ON DELETE SET NULL;
ALTER TABLE credit_topups        ADD COLUMN IF NOT EXISTS team_id UUID REFERENCES teams(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_subscription_payments_team_paid ON subscription_payments(team_id, paid_at DESC);
CREATE INDEX IF NOT EXISTS idx_credit_topups_team_created     ON credit_topups(team_id, created_at DESC);

UPDATE subscription_payments p
   SET team_id = COALESCE(
     u.team_id,
     (SELECT m.team_id FROM memberships m WHERE m.user_id = u.id ORDER BY m.created_at ASC LIMIT 1)
   )
  FROM users u
 WHERE u.id = p.user_id AND p.team_id IS NULL;

UPDATE credit_topups ct
   SET team_id = COALESCE(
     u.team_id,
     (SELECT m.team_id FROM memberships m WHERE m.user_id = u.id ORDER BY m.created_at ASC LIMIT 1)
   )
  FROM users u
 WHERE u.id = ct.user_id AND ct.team_id IS NULL;
