
CREATE TABLE IF NOT EXISTS brand_configs (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id            UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name               TEXT,
  palette            JSONB NOT NULL DEFAULT '{}'::jsonb,
  logo_urls          JSONB NOT NULL DEFAULT '{}'::jsonb,
  typography         JSONB NOT NULL DEFAULT '{}'::jsonb,
  voice_tone         TEXT,
  imagery_style      TEXT,
  iconography_style  TEXT,
  motion_personality TEXT,
  data_viz_palette   JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_brand_configs_team_unique
  ON brand_configs (team_id);
