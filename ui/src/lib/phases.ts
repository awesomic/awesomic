export const PHASE = {
  RESEARCH: "research",
  DESIGN_DIRECTION: "design_direction",
  UX_DESIGN: "ux_design",
  CONTENT_STRATEGY: "content_strategy",
  STYLE_PLANNER: "style_planner",
  UI_DESIGN: "ui_design",
  QUALITY_REVIEW: "quality_review",
  QUALITY_CHECK: "quality_check",
  DESIGN_IMPROVEMENT: "design_improvement",
  POLISH: "polish",
  REVIEW: "review",
  REVISION_EDIT: "revision_edit",
  ILLUSTRATION: "illustration",
  MOTION_DESIGN: "motion_design",
} as const;

export const PHASE_PREFIX = {
  UI_DESIGN_VARIANT: "ui_design_v",
  UI_DESIGN_PAGE: "ui_design_p_",
  REVISION_EDIT_PAGE: "revision_edit_p_",
  UI_DESIGN_PRESENTATIONS: "ui_design_presentations_",
  UI_DESIGN_PRESENTATION_SLIDE: "ui_design_presentations_p_slide_",
} as const;

export const INDEX_PAGE_PHASE = "ui_design_p_index";

/**
 * Default phase to fall back to when a task/run has no explicit artifact phase.
 * Used for legacy single-page artifacts and probe defaults.
 * Do NOT use in phase equality checks — use PHASE.UI_DESIGN directly for those.
 * See AGENTS.md § Conditional gotchas.
 */
export const DEFAULT_FALLBACK_PHASE: string = PHASE.UI_DESIGN;

/**
 * Shared upstream phases that run in parallel before ui_design across pipelines.
 * Backend has its own equivalent (TODO §14 — extract from orchestrator).
 */
export const SHARED_UPSTREAM_PHASES = [
  PHASE.RESEARCH,
  PHASE.UX_DESIGN,
  PHASE.CONTENT_STRATEGY,
  PHASE.STYLE_PLANNER,
] as const;
export type SharedUpstreamPhase = (typeof SHARED_UPSTREAM_PHASES)[number];

export const PHASE_RE = {
  VARIANT: /^ui_design_v\d+$/,
  PAGE: /^ui_design_p_[a-z][a-z0-9_-]*$/,
  REVISION_PAGE: /^revision_edit_p_[a-z][a-z0-9_-]*$/,
  PRESENTATION_SLIDE: /^ui_design_presentations_p_slide_(\d{2,3})$/,
} as const;

export const phaseForPageSlug = (slug: string): string => `${PHASE_PREFIX.UI_DESIGN_PAGE}${slug}`;
export const phaseForRevisionPageSlug = (slug: string): string => `${PHASE_PREFIX.REVISION_EDIT_PAGE}${slug}`;
export const phaseForPresentationSlide = (index: number): string =>
  `${PHASE_PREFIX.UI_DESIGN_PRESENTATION_SLIDE}${String(index).padStart(2, "0")}`;
