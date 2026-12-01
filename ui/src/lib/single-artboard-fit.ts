export interface SingleArtboardFitInput {
  containerWidth: number;
  containerHeight: number;
  artboardWidth: number;
  artboardHeight: number;
  paddingX: number;
  topOffset: number;
  minZoom: number;
}

export interface CanvasTransform {
  x: number;
  y: number;
  zoom: number;
}

/**
 * Computes the initial single-artboard transform from the same local
 * coordinate system ArtifactCanvas uses:
 *
 *   localLeft = containerWidth / 2 - artboardWidth / 2
 *   localTop  = containerHeight / 2 - artboardHeight / 2
 *
 * The result keeps the artifact's top edge at `topOffset` while fitting its
 * width into the visible canvas. It deliberately does not fit the full
 * document height: long landing pages would shrink into unreadable strips.
 */
export function computeSingleArtboardStartTransform({
  containerWidth,
  containerHeight,
  artboardWidth,
  artboardHeight,
  paddingX,
  topOffset,
  minZoom,
}: SingleArtboardFitInput): CanvasTransform | null {
  if (
    containerWidth <= 0 ||
    containerHeight <= 0 ||
    artboardWidth <= 0 ||
    artboardHeight <= 0 ||
    paddingX < 0 ||
    topOffset < 0 ||
    minZoom <= 0
  ) {
    return null;
  }

  const availableWidth = Math.max(1, containerWidth - paddingX * 2);
  const zoom = Math.max(minZoom, Math.min(1, availableWidth / artboardWidth));
  const localLeft = containerWidth / 2 - artboardWidth / 2;
  const localTop = containerHeight / 2 - artboardHeight / 2;
  return {
    x: (containerWidth - artboardWidth * zoom) / 2 - localLeft * zoom,
    y: topOffset - localTop * zoom,
    zoom,
  };
}

export interface SlideFit {
  zoom: number;
  offsetX: number;
  offsetY: number;
}

/**
 * Contain-fit for a fixed-aspect slide artboard, the way Google Slides / Figma
 * Slides fit a slide into a viewer: scale the artboard uniformly so it fits
 * inside the panel on BOTH axes, then center it — the unused axis becomes
 * neutral letterbox (top/bottom) or pillarbox (left/right) bands.
 *
 * Unlike `computeSingleArtboardStartTransform` (landing pages: width-fit, capped
 * at 1× so long documents scroll and never upscale), a slide MUST upscale to
 * fill a large panel — otherwise a big fullscreen render would show the slide
 * smaller than its intended size. So `zoom` is `min(panelW/artboardW,
 * panelH/artboardH)` with NO cap at 1.
 */
export function computeSlideFit(
  panelWidth: number,
  panelHeight: number,
  artboardWidth: number,
  artboardHeight: number,
): SlideFit | null {
  if (
    !Number.isFinite(panelWidth) ||
    !Number.isFinite(panelHeight) ||
    !Number.isFinite(artboardWidth) ||
    !Number.isFinite(artboardHeight) ||
    panelWidth <= 0 ||
    panelHeight <= 0 ||
    artboardWidth <= 0 ||
    artboardHeight <= 0
  ) {
    return null;
  }

  const zoom = Math.min(panelWidth / artboardWidth, panelHeight / artboardHeight);
  return {
    zoom,
    offsetX: (panelWidth - artboardWidth * zoom) / 2,
    offsetY: (panelHeight - artboardHeight * zoom) / 2,
  };
}
