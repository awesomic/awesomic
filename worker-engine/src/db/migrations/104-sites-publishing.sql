
CREATE TABLE sites (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id          UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  root_file_id        UUID REFERENCES project_files(id) ON DELETE CASCADE,
  name                TEXT NOT NULL CHECK (name <> ''),
  slug                TEXT NOT NULL,
  description         TEXT,
  status              TEXT NOT NULL DEFAULT 'draft'
                      CHECK (status IN ('draft', 'published', 'publish_failed', 'unpublished', 'archived')),
  homepage_path       TEXT NOT NULL DEFAULT '/',
  search_indexing     BOOLEAN NOT NULL DEFAULT FALSE,
  active_publish_id   UUID,
  metadata            JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by          UUID REFERENCES users(id) ON DELETE CASCADE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (project_id, slug)
);
CREATE INDEX idx_sites_project_updated ON sites(project_id, updated_at DESC)
  WHERE status <> 'archived';
CREATE TRIGGER trg_sites_updated_at BEFORE UPDATE ON sites
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE site_pages (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id            UUID NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  slug               TEXT NOT NULL,
  path               TEXT NOT NULL,
  title              TEXT NOT NULL,
  source_run_id      UUID REFERENCES runs(id) ON DELETE CASCADE,
  source_phase       TEXT,
  html_storage_path  TEXT,
  status             TEXT NOT NULL DEFAULT 'ready'
                     CHECK (status IN ('ready', 'missing', 'archived')),
  sort_order         INTEGER NOT NULL DEFAULT 0,
  metadata           JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (site_id, path)
);
CREATE INDEX idx_site_pages_site_order ON site_pages(site_id, sort_order, path);
CREATE TRIGGER trg_site_pages_updated_at BEFORE UPDATE ON site_pages
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE site_domains (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id      UUID NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  hostname     TEXT NOT NULL,
  kind         TEXT NOT NULL DEFAULT 'free_subdomain'
               CHECK (kind IN ('free_subdomain', 'custom')),
  status       TEXT NOT NULL DEFAULT 'active'
               CHECK (status IN ('pending', 'active', 'disabled')),
  is_primary   BOOLEAN NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (hostname)
);
CREATE INDEX idx_site_domains_site ON site_domains(site_id);
CREATE TRIGGER trg_site_domains_updated_at BEFORE UPDATE ON site_domains
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE site_publishes (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id                   UUID NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  source_kind               TEXT NOT NULL DEFAULT 'project_file'
                            CHECK (source_kind IN ('run_artifact', 'project_file')),
  source_run_id             UUID REFERENCES runs(id) ON DELETE CASCADE,
  source_artifact_file_id   UUID REFERENCES project_files(id) ON DELETE CASCADE,
  source_phase              TEXT,
  status                    TEXT NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending', 'publishing', 'published', 'failed', 'superseded')),
  storage_prefix            TEXT,
  error                     TEXT,
  created_by                UUID REFERENCES users(id) ON DELETE CASCADE,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at              TIMESTAMPTZ
);
CREATE INDEX idx_site_publishes_site_created ON site_publishes(site_id, created_at DESC);

ALTER TABLE sites ADD CONSTRAINT fk_sites_active_publish
  FOREIGN KEY (active_publish_id) REFERENCES site_publishes(id)
  ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE site_publish_pages (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  publish_id       UUID NOT NULL REFERENCES site_publishes(id) ON DELETE CASCADE,
  slug             TEXT NOT NULL,
  path             TEXT NOT NULL,
  storage_path     TEXT NOT NULL,
  content_type     TEXT NOT NULL DEFAULT 'text/html; charset=utf-8',
  size_bytes       BIGINT NOT NULL CHECK (size_bytes >= 0),
  checksum_sha256  TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (publish_id, path)
);
CREATE INDEX idx_site_publish_pages_publish_path ON site_publish_pages(publish_id, path);

CREATE TABLE site_publish_assets (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  publish_id       UUID NOT NULL REFERENCES site_publishes(id) ON DELETE CASCADE,
  path             TEXT NOT NULL,
  storage_path     TEXT NOT NULL,
  content_type     TEXT NOT NULL,
  size_bytes       BIGINT NOT NULL CHECK (size_bytes >= 0),
  checksum_sha256  TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (publish_id, path)
);
CREATE INDEX idx_site_publish_assets_publish_path ON site_publish_assets(publish_id, path);

CREATE TABLE site_publish_jobs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  publish_id  UUID NOT NULL REFERENCES site_publishes(id) ON DELETE CASCADE,
  status      TEXT NOT NULL DEFAULT 'completed'
              CHECK (status IN ('pending', 'running', 'completed', 'failed')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  locked_at   TIMESTAMPTZ,
  error       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_site_publish_jobs_status ON site_publish_jobs(status, created_at);
CREATE TRIGGER trg_site_publish_jobs_updated_at BEFORE UPDATE ON site_publish_jobs
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
