UPDATE users
   SET onboarding = (onboarding - 'welcome')
     || jsonb_build_object('welcome_before_reset', onboarding -> 'welcome')
 WHERE onboarding ? 'welcome'
   AND NOT onboarding ? 'welcome_before_reset';
