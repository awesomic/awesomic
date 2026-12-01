
CREATE TABLE IF NOT EXISTS openai_ads_leads (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  oppref TEXT NOT NULL
    CONSTRAINT openai_ads_leads_oppref_check CHECK (length(oppref) BETWEEN 1 AND 2048)
    CONSTRAINT openai_ads_leads_oppref_key UNIQUE,
  ip_address TEXT NULL,
  user_agent TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error TEXT NULL,
  sent_at TIMESTAMPTZ NULL,
  rejected_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS openai_ads_leads_waiting_idx
  ON openai_ads_leads (next_attempt_at)
  WHERE sent_at IS NULL AND rejected_at IS NULL;

CREATE INDEX IF NOT EXISTS openai_ads_leads_created_at_idx
  ON openai_ads_leads (created_at);
