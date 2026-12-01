
ALTER TABLE video_assets DROP CONSTRAINT video_assets_kind_check;
ALTER TABLE video_assets
  ADD CONSTRAINT video_assets_kind_check
  CHECK (kind IN (
    'uploaded_image', 'uploaded_video', 'uploaded_audio',
    'generated_image', 'generated_clip', 'final_export'
  ));
