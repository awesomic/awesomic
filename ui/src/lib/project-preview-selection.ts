import type { ProjectViewMode } from "../stores/project-view-store";

interface ProjectCanvasHighlightInput {
  viewMode: ProjectViewMode;
  inspectedFileId: string | null;
  activeTaskFileId: string | null;
}

/**
 * Active generated tasks must not write into selected-file state. Selection
 * opens an inspector/modal and owns the `file` query param; active-task focus is
 * only a passive canvas highlight.
 */
export function shouldMirrorActiveTaskFileToSelectedFile(_viewMode: ProjectViewMode): boolean {
  return false;
}

/**
 * `?file=` is owned by list-style file browsing. The Canvas inspector is an
 * in-canvas affordance; hydrating it from a stale URL param reopens the side
 * panel when switching into Canvas.
 */
export function shouldHydrateFileQueryIntoInspector(viewMode: ProjectViewMode): boolean {
  return viewMode === "list";
}

export function resolveProjectCanvasHighlightedFileId({
  viewMode,
  inspectedFileId,
  activeTaskFileId,
}: ProjectCanvasHighlightInput): string | null {
  if (viewMode !== "canvas") return null;
  return inspectedFileId ?? activeTaskFileId;
}
