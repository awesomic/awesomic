
CREATE TABLE video_comments (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  video_project_id  UUID NOT NULL REFERENCES video_projects(id) ON DELETE CASCADE,
  video_asset_id    UUID NOT NULL REFERENCES video_assets(id) ON DELETE CASCADE,
  frame_x           NUMERIC NOT NULL CHECK (frame_x >= 0 AND frame_x <= 1),
  frame_y           NUMERIC NOT NULL CHECK (frame_y >= 0 AND frame_y <= 1),
  timecode_seconds  NUMERIC NOT NULL CHECK (timecode_seconds >= 0),
  text              TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open', 'in_progress', 'resolved')),
  author_id         UUID REFERENCES users(id) ON DELETE SET NULL,
  author_name       TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at       TIMESTAMPTZ,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_video_comments_updated_at BEFORE UPDATE ON video_comments
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE INDEX idx_video_comments_project_status
  ON video_comments (video_project_id, status)
  WHERE status != 'resolved';

CREATE INDEX idx_video_comments_asset_timecode
  ON video_comments (video_asset_id, timecode_seconds);
