CREATE TABLE IF NOT EXISTS gallery_likes (
  gallery_item_id UUID NOT NULL REFERENCES gallery_items(id) ON DELETE CASCADE,
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (gallery_item_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_gallery_likes_user_created
  ON gallery_likes (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS gallery_item_copies (
  gallery_item_id UUID NOT NULL REFERENCES gallery_items(id) ON DELETE CASCADE,
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (gallery_item_id, user_id)
);

ALTER TABLE gallery_items
  ADD COLUMN IF NOT EXISTS models JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE gallery_items
  DROP CONSTRAINT IF EXISTS gallery_items_models_shape;

ALTER TABLE gallery_items
  ADD CONSTRAINT gallery_items_models_shape CHECK (
    jsonb_typeof(models) = 'array' AND jsonb_array_length(models) <= 16
  );

INSERT INTO gallery_categories (slug, label, position)
SELECT added.slug, added.label, base.max_position + added.step * 10
  FROM (VALUES
          ('posters', 'Posters', 1),
          ('social-media', 'Social media', 2),
          ('games', 'Games', 3),
          ('branding', 'Branding', 4)
       ) AS added (slug, label, step)
 CROSS JOIN (SELECT COALESCE(MAX(position), 0) AS max_position FROM gallery_categories) base
ON CONFLICT (slug) DO UPDATE SET is_active = TRUE;
