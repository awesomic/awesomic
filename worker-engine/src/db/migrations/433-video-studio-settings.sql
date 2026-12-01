
CREATE TABLE IF NOT EXISTS video_studio_settings (
  id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  video_studio_enabled BOOLEAN NOT NULL DEFAULT false,
  updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO video_studio_settings (id, video_studio_enabled) VALUES (true, false) ON CONFLICT (id) DO NOTHING;
