ALTER TABLE teams
  ADD COLUMN allowed_image_models TEXT[];

ALTER TABLE teams
  ADD COLUMN allowed_video_models TEXT[];

ALTER TABLE teams
  ADD CONSTRAINT teams_allowed_image_models_check
  CHECK (
    allowed_image_models IS NULL
    OR (
      cardinality(allowed_image_models) BETWEEN 1 AND 64
      AND array_position(allowed_image_models, NULL) IS NULL
    )
  );

ALTER TABLE teams
  ADD CONSTRAINT teams_allowed_video_models_check
  CHECK (
    allowed_video_models IS NULL
    OR (
      cardinality(allowed_video_models) BETWEEN 1 AND 64
      AND array_position(allowed_video_models, NULL) IS NULL
    )
  );
