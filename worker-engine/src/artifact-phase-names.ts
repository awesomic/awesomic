export const ARTIFACT_PHASE = {
  UI_DESIGN: "ui_design",
  POLISH: "polish",
  REVISION_EDIT: "revision_edit",
} as const;

export const ARTIFACT_PHASE_PREFIX = {
  UI_DESIGN_PAGE: "ui_design_p_",
  REVISION_EDIT_PAGE: "revision_edit_p_",
} as const;

export const ARTIFACT_PHASE_RE = {
  PRESENTATION_SLIDE: /^ui_design_presentations_p_slide_(\d{2,3})$/,
} as const;
