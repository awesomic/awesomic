/**
 * Pure helpers for the chat composer's drag-and-drop file attachments
 * (PR #466). Extracted from `AgentPromptBar.tsx` so the nested enter/leave
 * counter and the drop guards are unit-testable without a DOM (AGENTS.md § Large-file rule).
 */

/** True when a drag carries OS files (not text/links/etc.). */
export function isFileDrag(types: ArrayLike<string>): boolean {
  return Array.from(types).includes("Files");
}

export type DragDepthAction = "enter" | "leave";

/**
 * Nested drag enter/leave counter. Dragging over child elements fires
 * enter/leave pairs; counting depth (instead of toggling a boolean) keeps the
 * drop overlay stable until the pointer truly leaves. Depth never drops below 0.
 */
export function nextDragDepth(current: number, action: DragDepthAction): number {
  return action === "enter" ? current + 1 : Math.max(0, current - 1);
}

/**
 * Files to ingest from a drop event.
 *  - `null`  -> ignore the drop entirely (input disabled, or not a file drag).
 *  - `[]`    -> a file drag carrying no files (no-op, but the overlay resets).
 *  - File[]  -> the dropped files.
 */
export function droppableFiles(opts: {
  disabled: boolean;
  types: ArrayLike<string>;
  files: ArrayLike<File> | null | undefined;
}): File[] | null {
  if (opts.disabled || !isFileDrag(opts.types)) return null;
  return Array.from(opts.files ?? []);
}
