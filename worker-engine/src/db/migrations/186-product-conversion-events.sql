
CREATE TABLE IF NOT EXISTS product_conversion_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_name TEXT NOT NULL
    CHECK (event_name IN ('docs_cta_opened', 'first_generation')),
  docs_topic_id TEXT NOT NULL
    CHECK (docs_topic_id IN (
      'what-is-studio',
      'first-generation',
      'plans-and-credits',
      'how-the-agent-works',
      'brand-context',
      'create-landing-page',
      'create-presentation-deck',
      'create-web-app',
      'create-video',
      'publish-sites',
      'sharing-and-guest-access',
      'skills',
      'apps-and-tools',
      'scheduled-runs',
      'writing-effective-briefs',
      'landing-page-prompt-patterns',
      'generation-failed-or-stuck',
      'capabilities-models-and-limits'
    )),
  attribution_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + INTERVAL '90 days'),
  CONSTRAINT product_conversion_events_expiry_check CHECK (expires_at > created_at),
  UNIQUE (user_id, attribution_id, event_name)
);

CREATE INDEX IF NOT EXISTS product_conversion_events_expires_at_idx
  ON product_conversion_events (expires_at);
