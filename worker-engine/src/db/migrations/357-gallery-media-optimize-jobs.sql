CREATE TABLE IF NOT EXISTS gallery_media_optimize_jobs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  gallery_item_id UUID NOT NULL REFERENCES gallery_items(id) ON DELETE CASCADE,
  media_column    TEXT NOT NULL
                  CHECK (media_column IN ('thumbnail_url', 'submitted_url', 'motion_url')),
  source_url      TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'running', 'done', 'skipped', 'failed')),
  attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_until     TIMESTAMPTZ,
  last_error      TEXT CHECK (last_error IS NULL OR char_length(last_error) <= 500),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT gallery_media_optimize_jobs_source_key UNIQUE (gallery_item_id, media_column, source_url)
);

CREATE INDEX IF NOT EXISTS idx_gallery_media_optimize_jobs_status_created
  ON gallery_media_optimize_jobs (status, created_at);

ALTER TABLE gallery_items
  ADD COLUMN IF NOT EXISTS thumbnail_auto_poster BOOLEAN NOT NULL DEFAULT FALSE;

INSERT INTO gallery_media_optimize_jobs (gallery_item_id, media_column, source_url)
SELECT uploads.id, uploads.media_column, uploads.source_url
  FROM (
         SELECT gi.id, 'thumbnail_url' AS media_column, gi.thumbnail_url AS source_url,
                gi.created_at, 1 AS position
           FROM gallery_items gi
         UNION ALL
         SELECT gi.id, 'submitted_url', gi.submitted_url, gi.created_at, 2
           FROM gallery_items gi
          WHERE gi.submitted_url IS DISTINCT FROM gi.thumbnail_url
         UNION ALL
         SELECT gi.id, 'motion_url', gi.motion_url, gi.created_at, 3
           FROM gallery_items gi
          WHERE gi.motion_url IS DISTINCT FROM gi.thumbnail_url
            AND gi.motion_url IS DISTINCT FROM gi.submitted_url
       ) uploads
 WHERE uploads.source_url ~* (
         '^/trends/' || uploads.id::text ||
         '/uploads/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(jpg|png|webp|mp4|webm|mov)$'
       )
 ORDER BY uploads.created_at, uploads.id, uploads.position
ON CONFLICT (gallery_item_id, media_column, source_url) DO NOTHING;
