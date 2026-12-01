/**
 * Semantic zoom band resolver (FINAL-PLAN §4.6 + T2.4). Maps the current
 * canvas transform scale onto one of five bands so tiles render the
 * appropriate level of detail without layout thrash. Pure function —
 * tile components read `band` and CSS-opacity between states (no DOM
 * removal, no layout shift).
 *
 *  Far (≤ 0.15)  Colour dot only — the pixels are too tiny to carry
 *                information, a 4-6 px accent circle keeps the file
 *                findable on the minimap-sized canvas.
 *  Distant       Single-line filename on top of a neutral tile.
 *  Default       Normal tile rendering (mold + filename on hover).
 *  Focus         Tile + purpose chip + metadata row — what an
 *                inspector preview would carry.
 *  Close         Full-res preview; at Close the tile should lean toward
 *                native controls (video scrubber, PDF page nav) because
 *                the user is clearly focused on one asset.
 */

export type SemanticZoomBand = "far" | "distant" | "default" | "focus" | "close";

const FAR_MAX = 0.15;
const DISTANT_MAX = 0.5;
const DEFAULT_MAX = 1.5;
const FOCUS_MAX = 3;

export function resolveSemanticZoomBand(scale: number): SemanticZoomBand {
  if (!Number.isFinite(scale) || scale <= FAR_MAX) return "far";
  if (scale <= DISTANT_MAX) return "distant";
  if (scale <= DEFAULT_MAX) return "default";
  if (scale <= FOCUS_MAX) return "focus";
  return "close";
}
