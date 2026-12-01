
CREATE TABLE gallery_items (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title          TEXT NOT NULL,
  category       TEXT NOT NULL DEFAULT 'landing-page',
  thumbnail_url  TEXT,
  access_type    TEXT NOT NULL DEFAULT 'free'
    CHECK (access_type IN ('free', 'premium')),
  sort_order     INTEGER NOT NULL DEFAULT 0,
  is_published   BOOLEAN NOT NULL DEFAULT FALSE,
  status         TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  run_id         UUID REFERENCES runs(id) ON DELETE SET NULL,
  submitted_url  TEXT,
  prompt         TEXT,
  submitted_by   UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_by    UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at    TIMESTAMPTZ,
  added_by       UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_gallery_items_updated_at BEFORE UPDATE ON gallery_items
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE INDEX idx_gallery_published ON gallery_items(is_published, sort_order)
  WHERE is_published = TRUE AND status = 'approved';

CREATE UNIQUE INDEX idx_gallery_run_id ON gallery_items(run_id)
  WHERE run_id IS NOT NULL;

CREATE INDEX idx_gallery_status ON gallery_items(status)
  WHERE status = 'pending';
