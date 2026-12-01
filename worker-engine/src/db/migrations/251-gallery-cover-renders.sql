
CREATE TABLE gallery_cover_renders (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq                  BIGSERIAL,
  gallery_item_id      UUID NOT NULL REFERENCES gallery_items(id) ON DELETE CASCADE,
  source_publish_id    UUID NOT NULL REFERENCES gallery_publishes(id) ON DELETE CASCADE,
  manifest_hash        TEXT NOT NULL CHECK (manifest_hash ~ '^[0-9a-f]{64}$'),
  render_spec_version  TEXT NOT NULL CHECK (char_length(render_spec_version) BETWEEN 1 AND 64),
  generation           INTEGER NOT NULL CHECK (generation > 0),
  status               TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'ready', 'failed', 'cancelled', 'superseded', 'ambiguous')),
  idempotency_key      TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  requested_by         UUID REFERENCES users(id) ON DELETE SET NULL,
  lease_token          UUID,
  lease_expires_at     TIMESTAMPTZ,
  attempt_count        INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  video_storage_key    TEXT,
  poster_storage_key   TEXT,
  video_sha256         TEXT CHECK (video_sha256 IS NULL OR video_sha256 ~ '^[0-9a-f]{64}$'),
  poster_sha256        TEXT CHECK (poster_sha256 IS NULL OR poster_sha256 ~ '^[0-9a-f]{64}$'),
  video_bytes          BIGINT CHECK (video_bytes IS NULL OR video_bytes > 0),
  poster_bytes         BIGINT CHECK (poster_bytes IS NULL OR poster_bytes > 0),
  render_duration_ms   INTEGER CHECK (render_duration_ms IS NULL OR render_duration_ms >= 0),
  error_code           TEXT CHECK (error_code IS NULL OR char_length(error_code) BETWEEN 1 AND 64),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at           TIMESTAMPTZ,
  finished_at          TIMESTAMPTZ,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT gallery_cover_renders_running_lease_check CHECK (
    status <> 'running' OR (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
  ),
  CONSTRAINT gallery_cover_renders_ready_output_check CHECK (
    status <> 'ready' OR (
      video_storage_key IS NOT NULL AND poster_storage_key IS NOT NULL AND
      video_sha256 IS NOT NULL AND poster_sha256 IS NOT NULL AND
      video_bytes IS NOT NULL AND poster_bytes IS NOT NULL AND
      render_duration_ms IS NOT NULL AND finished_at IS NOT NULL
    )
  ),
  UNIQUE (gallery_item_id, idempotency_key),
  UNIQUE (gallery_item_id, generation)
);

CREATE INDEX idx_gallery_cover_renders_item_seq
  ON gallery_cover_renders(gallery_item_id, seq DESC);
CREATE INDEX idx_gallery_cover_renders_claim
  ON gallery_cover_renders(created_at, id)
  WHERE status = 'queued';

CREATE UNIQUE INDEX idx_gallery_cover_renders_live_source
  ON gallery_cover_renders(gallery_item_id, source_publish_id, manifest_hash, render_spec_version)
  WHERE status IN ('queued', 'running');

ALTER TABLE gallery_items
  ADD COLUMN active_cover_render_id UUID REFERENCES gallery_cover_renders(id) ON DELETE SET NULL;

CREATE TABLE gallery_cover_cleanup_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  render_id UUID NOT NULL,
  gallery_item_id UUID NOT NULL,
  source_publish_id UUID NOT NULL,
  manifest_hash TEXT NOT NULL CHECK (manifest_hash ~ '^[0-9a-f]{64}$'),
  render_spec_version TEXT NOT NULL CHECK (char_length(render_spec_version) BETWEEN 1 AND 64),
  media_kind TEXT NOT NULL CHECK (media_kind IN ('video', 'poster')),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  storage_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'quarantined')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_token UUID,
  lease_expires_at TIMESTAMPTZ,
  last_error_code TEXT CHECK (last_error_code IS NULL OR char_length(last_error_code) BETWEEN 1 AND 64),
  quarantined_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT gallery_cover_cleanup_lease_check CHECK (
    (lease_token IS NULL) = (lease_expires_at IS NULL)
  )
);

CREATE INDEX idx_gallery_cover_cleanup_due
  ON gallery_cover_cleanup_jobs(next_attempt_at, lease_expires_at)
  WHERE status = 'pending';

CREATE FUNCTION enqueue_gallery_cover_cleanup_before_render_delete()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.video_storage_key IS NOT NULL AND OLD.video_sha256 IS NOT NULL THEN
    INSERT INTO gallery_cover_cleanup_jobs(
      render_id, gallery_item_id, source_publish_id, manifest_hash,
      render_spec_version, media_kind, sha256, storage_key
    ) VALUES (
      OLD.id, OLD.gallery_item_id, OLD.source_publish_id, OLD.manifest_hash,
      OLD.render_spec_version, 'video', OLD.video_sha256, OLD.video_storage_key
    ) ON CONFLICT(storage_key) DO NOTHING;
  END IF;
  IF OLD.poster_storage_key IS NOT NULL AND OLD.poster_sha256 IS NOT NULL THEN
    INSERT INTO gallery_cover_cleanup_jobs(
      render_id, gallery_item_id, source_publish_id, manifest_hash,
      render_spec_version, media_kind, sha256, storage_key
    ) VALUES (
      OLD.id, OLD.gallery_item_id, OLD.source_publish_id, OLD.manifest_hash,
      OLD.render_spec_version, 'poster', OLD.poster_sha256, OLD.poster_storage_key
    ) ON CONFLICT(storage_key) DO NOTHING;
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER gallery_cover_cleanup_before_render_delete
BEFORE DELETE ON gallery_cover_renders
FOR EACH ROW EXECUTE FUNCTION enqueue_gallery_cover_cleanup_before_render_delete();

CREATE TABLE gallery_cover_admission_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  gallery_item_id UUID NOT NULL,
  source_publish_id UUID NOT NULL,
  requested_by UUID,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_token UUID,
  lease_expires_at TIMESTAMPTZ,
  last_error_code TEXT CHECK (last_error_code IS NULL OR char_length(last_error_code) BETWEEN 1 AND 64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (gallery_item_id, source_publish_id),
  CONSTRAINT gallery_cover_admission_lease_check CHECK (
    (lease_token IS NULL) = (lease_expires_at IS NULL)
  )
);

CREATE INDEX idx_gallery_cover_admission_due
  ON gallery_cover_admission_jobs(next_attempt_at, lease_expires_at);

CREATE FUNCTION enqueue_initial_gallery_cover_admission()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'approved' AND NEW.is_published = TRUE AND NEW.active_publish_id IS NOT NULL THEN
    INSERT INTO gallery_cover_admission_jobs(gallery_item_id, source_publish_id, requested_by)
    VALUES (NEW.id, NEW.active_publish_id, COALESCE(NEW.reviewed_by, NEW.added_by))
    ON CONFLICT(gallery_item_id, source_publish_id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER gallery_cover_initial_admission_after_item_mutation
AFTER INSERT OR UPDATE OF active_publish_id, status, is_published ON gallery_items
FOR EACH ROW EXECUTE FUNCTION enqueue_initial_gallery_cover_admission();
