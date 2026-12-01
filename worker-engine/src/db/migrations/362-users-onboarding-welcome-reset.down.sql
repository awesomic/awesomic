UPDATE users
   SET onboarding = (onboarding - 'welcome_before_reset')
     || jsonb_build_object('welcome', COALESCE(onboarding -> 'welcome', onboarding -> 'welcome_before_reset'))
 WHERE onboarding ? 'welcome_before_reset';
