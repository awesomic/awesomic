
CREATE TABLE gallery_publishes (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq             BIGSERIAL,
  gallery_item_id UUID NOT NULL REFERENCES gallery_items(id) ON DELETE CASCADE,
  status          TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'ready', 'failed')),
  provenance      TEXT NOT NULL
    CHECK (provenance IN ('submission', 'admin-direct-add', 'migration')),
  entry_path      TEXT NOT NULL DEFAULT 'index.html',
  storage_prefix  TEXT,
  manifest_hash   TEXT,
  failure_code    TEXT,
  failure_detail  TEXT,
  source_run_id   UUID REFERENCES runs(id) ON DELETE SET NULL,
  source_url      TEXT,
  created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ready_at        TIMESTAMPTZ
);

CREATE INDEX idx_gallery_publishes_item ON gallery_publishes(gallery_item_id, seq DESC);

CREATE UNIQUE INDEX idx_gallery_publishes_item_hash ON gallery_publishes(gallery_item_id, manifest_hash)
  WHERE status = 'ready' AND manifest_hash IS NOT NULL;

CREATE TABLE gallery_publish_files (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  gallery_publish_id UUID NOT NULL REFERENCES gallery_publishes(id) ON DELETE CASCADE,
  relative_path     TEXT NOT NULL,
  storage_key       TEXT NOT NULL,
  mime_type         TEXT NOT NULL,
  size_bytes        BIGINT NOT NULL CHECK (size_bytes >= 0),
  sha256            TEXT NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX idx_gallery_publish_files_path ON gallery_publish_files(gallery_publish_id, relative_path);

ALTER TABLE gallery_items
  ADD COLUMN active_publish_id UUID REFERENCES gallery_publishes(id) ON DELETE SET NULL,
  ADD COLUMN previous_publish_id UUID REFERENCES gallery_publishes(id) ON DELETE SET NULL,
  ADD COLUMN unrecoverable_reason TEXT;
