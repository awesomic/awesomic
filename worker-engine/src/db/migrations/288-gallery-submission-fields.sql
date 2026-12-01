ALTER TABLE gallery_items
  ADD COLUMN IF NOT EXISTS motion_url TEXT,
  ADD COLUMN IF NOT EXISTS tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS metadata JSONB;

ALTER TABLE gallery_items
  DROP CONSTRAINT IF EXISTS gallery_items_tags_shape,
  DROP CONSTRAINT IF EXISTS gallery_items_metadata_shape;

ALTER TABLE gallery_items
  ADD CONSTRAINT gallery_items_tags_shape CHECK (
    jsonb_typeof(tags) = 'array' AND jsonb_array_length(tags) <= 32 AND
    length(tags::text) <= 4096
  ),
  ADD CONSTRAINT gallery_items_metadata_shape CHECK (
    metadata IS NULL OR (jsonb_typeof(metadata) = 'object' AND length(metadata::text) <= 8192)
  );

CREATE INDEX IF NOT EXISTS idx_gallery_items_tags_gin ON gallery_items USING GIN (tags);

CREATE TABLE IF NOT EXISTS gallery_categories (
  slug       TEXT PRIMARY KEY CHECK (BTRIM(slug) <> ''),
  label      TEXT NOT NULL CHECK (BTRIM(label) <> ''),
  position   INTEGER NOT NULL,
  is_active  BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO gallery_categories (slug, label, position) VALUES
  ('landing-page', 'Landing page', 10),
  ('emails', 'Emails', 20),
  ('presentations', 'Presentations', 30),
  ('apps', 'Apps', 40),
  ('ads', 'Ads', 50),
  ('videos', 'Videos', 60)
ON CONFLICT (slug) DO NOTHING;

INSERT INTO gallery_categories (slug, label, position, is_active)
SELECT used.category,
       COALESCE(NULLIF(UPPER(LEFT(used.words, 1)) || SUBSTRING(used.words FROM 2), ''), used.category),
       1000 + ROW_NUMBER() OVER (ORDER BY used.category)::integer,
       used.published
  FROM (
    SELECT category,
           LOWER(BTRIM(REGEXP_REPLACE(category, '[-_[:space:]]+', ' ', 'g'))) AS words,
           BOOL_OR(is_published AND status = 'approved') AS published
      FROM gallery_items
     GROUP BY category
  ) used
 WHERE BTRIM(used.category) <> ''
ON CONFLICT (slug) DO NOTHING;

UPDATE gallery_items SET category = 'landing-page' WHERE BTRIM(category) = '';
