import type { ManifestSlide, PresentationAspectRatio } from "./artifact-manifest-types";
import { PHASE_RE, phaseForPresentationSlide } from "./phases";
import { extractSlidePhase } from "./slide-phase";
import { STEP_STATUS } from "./status";

/**
 * Canonical slide artboard sizes, in CSS px. These are the SAME viewport the
 * backend renders/validates slides against (`presentation-render-fit.ts`
 * DEFAULT_VIEWPORT = 1280×720; the presentation-design skill authors slides as
 * `.slide { width:100vw; height:100vh }` and fails any slide that overflows a
 * 1280×720 viewport). The preview MUST render at the size QA validated, so the
 * split/fullscreen preview and the backend agree pixel-for-pixel.
 */
export const SLIDE_ARTBOARD_16_9 = { width: 1280, height: 720 } as const;
export const SLIDE_ARTBOARD_9_16 = { width: 720, height: 1280 } as const;

/** Fixed slide artboard dimensions by aspect — one source of truth. */
export function computeSlideDimensions(aspect: PresentationAspectRatio): { width: number; height: number } {
  return aspect === "9:16" ? { ...SLIDE_ARTBOARD_9_16 } : { ...SLIDE_ARTBOARD_16_9 };
}

/**
 * Slide artboard for a preview surface: 16:9 by default, 9:16 only when the deck
 * manifest explicitly says so. Slide content is authored at a fixed aspect and
 * carries no runtime aspect signal, so an unknown aspect defaults to the common
 * 16:9 rather than guessing from the panel.
 */
export function resolveSlideArtboard(aspect: PresentationAspectRatio | null | undefined): {
  width: number;
  height: number;
} {
  return aspect === "9:16" ? { ...SLIDE_ARTBOARD_9_16 } : { ...SLIDE_ARTBOARD_16_9 };
}

/**
 * Per-slide derived props consumed by `<PresentationSlideArtboard>`.
 *
 * Extracted from the inline `presentationSlides.map` body in
 * `ArtifactCanvas.tsx` to:
 * - de-bloat the render (was ~30 lines per slide of derivations)
 * - make the derivations testable without mounting the canvas
 * - document the load-bearing comments in one place so a future refactor
 *   can't silently drop a gotcha (bug v24/v25: cross-run slides pinning
 *   comments to the WRONG run; the v21-era "slide phase key" fix).
 */
export interface SlideRenderProps {
  slideKey: string;
  slidePhase: string;
  targetSlidePhase: string;
  canonicalPhase: string;
  slideSourceRunId: string;
  url: string | null;
  hasNarrativeTitle: boolean;
  isReady: boolean;
  isActive: boolean;
}

export function computeSlideRenderProps(
  slide: ManifestSlide,
  ctx: {
    previewRunId: string;
    isTaskRunning: boolean;
    /** Keyed by phase name — `ui_design_presentations_p_slide_NN`. */
    pipelineSteps: Record<string, { status: string }>;
  },
): SlideRenderProps {
  const slideStatus = slide.status;
  const isReady = slideStatus === "ready";

  // Key self-describes (runId, slideIndex, status) — gotcha #16 applied.
  // Including status forces a controlled remount on pending→ready so the
  // iframe mounts cleanly over the placeholder rather than the placeholder
  // persisting.
  const slideKey = `${ctx.previewRunId}:${slide.index}:${slideStatus}`;

  const hasNarrativeTitle =
    typeof slide.title === "string" && slide.title.trim().length > 0 && slide.title !== `Slide ${slide.index}`;

  // Regex-scan handles both relative (`<phase>/index.html`) and absolute
  // (`/api/artifacts/{runId}/<phase>/...`) paths. A naive
  // `split("/")[0]` returned "api" for cross-run absolute paths, which
  // broke pin targeting → phantom-slides bug.
  const slidePhase = extractSlidePhase(slide.path) ?? "";

  // Active = the worker step for this slide is currently running. For
  // pending slides whose path is empty we synthesise the canonical phase
  // name; pipelineSteps is keyed by the slide phase the orchestrator
  // inserted (`ui_design_presentations_p_slide_NN`).
  const canonicalPhase = phaseForPresentationSlide(slide.index);
  const targetSlidePhase = slidePhase || canonicalPhase;
  const isActive = !isReady && ctx.isTaskRunning && ctx.pipelineSteps[targetSlidePhase]?.status === STEP_STATUS.RUNNING;

  const url = isReady
    ? slide.path.startsWith("/")
      ? slide.path
      : `/api/artifacts/${ctx.previewRunId}/${slide.path}`
    : null;

  // If the slide was inherited from a parent run (cross-run absolute path
  // like `/api/artifacts/{parentId}/...`), comments must pin to that
  // PARENT run — the content the user is looking at lives there.
  // Otherwise the comment's `target_artifact_run_id` captures the current
  // task run, which is the revision that merely wraps the parent's
  // artifacts. Bug v24/v25: comment drawn on Run #1's slide ended up
  // building a revision from Run #2.
  const parentRunMatch = slide.path.startsWith("/") ? /^\/api\/artifacts\/([a-f0-9-]{36})\//.exec(slide.path) : null;
  const slideSourceRunId = parentRunMatch?.[1] ?? ctx.previewRunId;

  return {
    slideKey,
    slidePhase,
    targetSlidePhase,
    canonicalPhase,
    slideSourceRunId,
    url,
    hasNarrativeTitle,
    isReady,
    isActive,
  };
}

interface CommentTargetLike {
  viewport?: "desktop" | "tablet" | "mobile" | null;
  targetArtifactPhase?: string | null;
  targetArtifactRunId?: string | null;
  targetPath?: string | null;
  pageSlug?: string | null;
  anchorQuote?: string | null;
}

function normalizeTargetToken(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const PRESENTATION_SLIDE_PHASE_RE = PHASE_RE.PRESENTATION_SLIDE;

export function matchPresentationSlidePhaseToken(phase: string | null | undefined): number | null {
  const normalized = normalizeTargetToken(phase);
  if (!normalized) return null;
  const match = PRESENTATION_SLIDE_PHASE_RE.exec(normalized);
  if (!match) return null;
  const index = Number.parseInt(match[1]!, 10);
  return Number.isFinite(index) && index >= 1 ? index : null;
}

export function commentMatchesOverlayTarget(
  comment: CommentTargetLike,
  viewport: "desktop" | "tablet" | "mobile",
  targetArtifactRunId?: string | null,
  targetArtifactPhase?: string | null,
  targetPath?: string | null,
): boolean {
  // A comment on a passage of a document reads the same at every device width.
  if (comment.anchorQuote == null && (comment.viewport ?? "desktop") !== viewport) return false;

  const overlayPhase = normalizeTargetToken(targetArtifactPhase);
  const overlayRunId = normalizeTargetToken(targetArtifactRunId);
  const overlayPath = normalizeTargetToken(targetPath);
  const commentPhase = normalizeTargetToken(comment.targetArtifactPhase);
  const commentRunId = normalizeTargetToken(comment.targetArtifactRunId);
  const commentPath = normalizeTargetToken(
    comment.targetPath ?? (comment.pageSlug ? `${comment.pageSlug}.html` : null),
  );
  const isStrictSlideOverlay = overlayPhase ? matchPresentationSlidePhaseToken(overlayPhase) != null : false;

  if (overlayPath && commentPath && commentPath !== overlayPath) return false;

  if (overlayPhase) {
    if (!commentPhase) return !isStrictSlideOverlay;
    if (commentPhase !== overlayPhase) return false;
  }

  if (overlayRunId) {
    if (!commentRunId) return !isStrictSlideOverlay;
    if (commentRunId !== overlayRunId) return false;
  }

  return true;
}

type SingleCommentFocusArgs = {
  kind: "single";
  containerWidth: number;
  containerHeight: number;
  zoom: number;
  artboardWidth: number;
  artboardHeight: number;
  commentX: number;
  commentY: number;
};

type PresentationCommentFocusArgs = {
  kind: "presentation";
  containerWidth: number;
  containerHeight: number;
  zoom: number;
  slideWidth: number;
  slideHeight: number;
  totalWidth: number;
  stripTop: number;
  slideOffset: number;
  commentX: number;
  commentY: number;
};

export function computeCommentFocusTransform(
  args: SingleCommentFocusArgs | PresentationCommentFocusArgs,
): { x: number; y: number } | null {
  if (
    !Number.isFinite(args.containerWidth) ||
    !Number.isFinite(args.containerHeight) ||
    !Number.isFinite(args.zoom) ||
    args.containerWidth <= 0 ||
    args.containerHeight <= 0 ||
    args.zoom <= 0
  ) {
    return null;
  }

  const toPx = (percent: number, size: number) => (percent / 100) * size;
  const localPoint =
    args.kind === "single"
      ? {
          x: args.containerWidth / 2 - args.artboardWidth / 2 + toPx(args.commentX, args.artboardWidth),
          y: args.containerHeight / 2 - args.artboardHeight / 2 + toPx(args.commentY, args.artboardHeight),
        }
      : {
          x: args.containerWidth / 2 - args.totalWidth / 2 + args.slideOffset + toPx(args.commentX, args.slideWidth),
          y: args.stripTop + toPx(args.commentY, args.slideHeight),
        };

  return {
    x: args.containerWidth / 2 - localPoint.x * args.zoom,
    y: args.containerHeight / 2 - localPoint.y * args.zoom,
  };
}
