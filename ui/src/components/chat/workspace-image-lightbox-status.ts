import type { ImageViewerStatus } from "../shared/image-viewer-modal";

/** Render phase reported by `WorkspacePublicationImage`. */
export type WorkspaceImagePublicationRenderPhase = "loading" | "loaded" | "exhausted";

/** Maps one surface's publication phase to what an open lightbox should show. */
export function lightboxStatusFor(phase: WorkspaceImagePublicationRenderPhase): ImageViewerStatus {
  switch (phase) {
    case "loaded":
      return "ready";
    case "exhausted":
      return "failed";
    case "loading":
      return "loading";
  }
}

/**
 * Several surfaces can show the same file. Any decoded surface proves the bytes are readable.
 * Do not report failure while another surface can still discover the file; unreported surfaces
 * count as loading.
 */
export function lightboxStatusForSurfaces(
  phases: ReadonlyArray<WorkspaceImagePublicationRenderPhase | undefined>,
): ImageViewerStatus {
  if (phases.includes("loaded")) return "ready";
  if (phases.length === 0 || phases.some((phase) => phase !== "exhausted")) return "loading";
  return "failed";
}
