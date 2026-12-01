
UPDATE teams t
SET feature_flags = COALESCE(t.feature_flags, '{}'::jsonb) || jsonb_build_object('custom_proxy', true)
WHERE EXISTS (
  SELECT 1
    FROM memberships m
    JOIN provider_subscription_accounts a ON a.user_id = m.user_id
   WHERE m.team_id = t.id
     AND a.connection_kind = 'custom_proxy'
     AND a.status <> 'revoked'
);
