
CREATE TABLE templates (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source          TEXT NOT NULL,                                    -- 'repo' | 'promoted'
  source_id       TEXT NOT NULL,                                    -- slug
  kind            TEXT NOT NULL,                                    -- 'landing' | 'dashboard' | 'pricing' | 'portfolio' | 'other'
  name            TEXT NOT NULL CHECK (name <> ''),
  description     TEXT,
  tags            TEXT[] NOT NULL DEFAULT '{}',
  html            TEXT NOT NULL,                                    -- artifact body, not embedded
  descriptor      TEXT NOT NULL,                                    -- the embedded text (Req 1.5)
  slots           JSONB NOT NULL DEFAULT '{}'::jsonb,               -- HINTS only; customizer not constrained (Req 3.2)
  content_hash    TEXT NOT NULL,                                    -- sha256(html + descriptor); skip re-embed when unchanged
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (source IN ('repo', 'promoted')),
  CHECK (kind   IN ('landing', 'dashboard', 'pricing', 'portfolio', 'other')),
  UNIQUE (source, source_id)
);

CREATE INDEX idx_templates_source_kind ON templates (source, kind);
CREATE INDEX idx_templates_updated     ON templates (updated_at DESC);

CREATE OR REPLACE FUNCTION trg_templates_set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_templates_updated_at
  BEFORE UPDATE ON templates
  FOR EACH ROW
  EXECUTE FUNCTION trg_templates_set_updated_at();
