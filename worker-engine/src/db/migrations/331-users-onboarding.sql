ALTER TABLE users
  ADD COLUMN IF NOT EXISTS onboarding JSONB NOT NULL DEFAULT '{}'::jsonb
    CONSTRAINT users_onboarding_is_object CHECK (jsonb_typeof(onboarding) = 'object');

UPDATE users u
   SET onboarding = u.onboarding
     || jsonb_build_object('welcome', jsonb_build_object('status', 'done', 'at', now()))
 WHERE u.onboarding -> 'welcome' IS NULL
   AND NOT (
     u.password_hash IS NULL
     AND EXISTS (
       SELECT 1 FROM marketplace_identities mi
        WHERE mi.user_id = u.id AND mi.link_source = 'migration'
     )
     AND NOT EXISTS (SELECT 1 FROM user_oauth_identities oi WHERE oi.user_id = u.id)
   );
