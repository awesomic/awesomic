DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM video_assets WHERE kind IN ('uploaded_video', 'uploaded_audio')) THEN
    ALTER TABLE video_assets DROP CONSTRAINT IF EXISTS video_assets_kind_check;
    ALTER TABLE video_assets
      ADD CONSTRAINT video_assets_kind_check
      CHECK (kind IN (
        'uploaded_image', 'generated_image',
        'generated_clip', 'final_export'
      ));
  END IF;
END $$;
