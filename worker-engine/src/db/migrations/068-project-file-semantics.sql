
CREATE TABLE project_file_semantics (
  file_id        UUID PRIMARY KEY REFERENCES project_files(id) ON DELETE CASCADE,
  asset_class    TEXT NOT NULL CHECK (asset_class IN (
    'logo','font','color_palette','mascot','background_image','banner',
    'graphic','presentation_pdf','figma','website','screenshot','copy_doc',
    'generated_artifact','other'
  )),
  authority      TEXT NOT NULL CHECK (authority IN (
    'canonical','strict_reuse','reference_only','inspiration','deprecated','forbidden'
  )),
  reuse_policy   TEXT NOT NULL CHECK (reuse_policy IN (
    'reusable','strict_reuse','reference_only','ask_first','forbidden'
  )),
  classified_by  TEXT NOT NULL CHECK (classified_by IN ('heuristic','agent','user')),
  classified_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  metadata       JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX project_file_semantics_class_idx
  ON project_file_semantics(asset_class);
CREATE INDEX project_file_semantics_authority_idx
  ON project_file_semantics(authority);
