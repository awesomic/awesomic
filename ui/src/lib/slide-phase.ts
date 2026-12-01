/**
 * Extract the `ui_design_presentations_p_slide_NN` phase token from a slide
 * manifest path. Handles both relative (`<phase>/index.html`) and absolute
 * (`/api/artifacts/{runId}/<phase>/index.html`) forms.
 *
 * Why this matters: `target_artifact_phase` on a pixel comment feeds
 * `extractPresentationTargetSlides()` in the revision router. If we miss the
 * phase extraction (e.g. naive `split("/")[0]` on an absolute path yields
 * `"api"`), the router sees zero slide targets and compiles a fresh full-deck
 * pipeline — the phantom-slides bug from image-v7. Centralised here so canvas
 * and any future consumer share one source of truth.
 */

import { PHASE_PREFIX } from "./phases";

const SLIDE_PHASE_RE = new RegExp(`${PHASE_PREFIX.UI_DESIGN_PRESENTATION_SLIDE}\\d{2,3}`);

export function extractSlidePhase(path: string | null | undefined): string | null {
  if (typeof path !== "string" || path.length === 0) return null;
  const m = SLIDE_PHASE_RE.exec(path);
  return m ? m[0] : null;
}
