/**
 * Pure decision: which (if any) overlay should the canvas render? Pulled out of
 * the component so the truth table is unit-testable and adding a new canvas
 * type doesn't pile yet another boolean onto the same `else if` chain.
 *
 * Returns the overlay kind, or `null` when the canvas itself (artifact /
 * variants / presentation strip / multi-page strip) is the user-facing surface
 * and no overlay should compete with it.
 *
 * Why this lives in /lib instead of next to ArtifactCanvas: the test file used
 * to import directly from the component, but `bun test` flakes on `@/*` alias
 * resolution for freshly-added imports inside the component graph (AGENTS.md
 * gotcha #13). Co-locating the pure logic here keeps the test cheap and stable.
 */
export function computeCanvasOverlay(args: {
  hasTask: boolean;
  isFailed: boolean;
  hasArtifactUrl: boolean;
  isVariantsStillGenerating: boolean;
  isTaskRunning: boolean;
  isWaitingSelection: boolean;
  showVariantCanvas: boolean;
  showPresentationCanvas: boolean;
  showMultiPageCanvas: boolean;
  isResolvingArtifact: boolean;
  suppressFailedStateForPresentation: boolean;
}): "empty" | "failed" | "loading" | "resolving" | null {
  if (!args.hasTask) return "empty";
  if (args.isFailed && !args.hasArtifactUrl && !args.suppressFailedStateForPresentation) return "failed";
  if (args.isVariantsStillGenerating) return "loading";
  // Loading state suppressed when a live canvas (slides / variants) is the hero.
  if (args.isTaskRunning && !args.isWaitingSelection && !args.showVariantCanvas && !args.showPresentationCanvas) {
    return "loading";
  }
  if (
    args.isResolvingArtifact &&
    !args.hasArtifactUrl &&
    !args.isWaitingSelection &&
    !args.showVariantCanvas &&
    !args.showMultiPageCanvas &&
    !args.showPresentationCanvas
  ) {
    return "resolving";
  }
  if (!args.hasArtifactUrl && !args.isWaitingSelection && !args.showVariantCanvas && !args.showPresentationCanvas) {
    return "empty";
  }
  return null;
}
