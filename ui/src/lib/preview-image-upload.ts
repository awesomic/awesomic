/**
 * Pure path helpers for the visual-editor image swap (§52 PR-4).
 *
 * A swapped image is uploaded into the artifact's own workspace so the persisted
 * source can reference it by a relative path (resolved by the preview inliner on
 * reload, like any other authored asset). The upload lands in a `somic-edits/`
 * folder next to the edited HTML file; the source `src` becomes that
 * folder-relative reference so it resolves the same regardless of how deep the
 * HTML file sits in the workspace.
 */

const EDIT_ASSET_DIR = "somic-edits";

/** Directory part of a workspace-relative path ("" for a root-level file). */
function dirOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? "" : path.slice(0, idx);
}

/** Lowercased, sanitized file extension from a filename, falling back to `png`. */
export function imageExtension(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  const raw = dot === -1 ? "" : fileName.slice(dot + 1).toLowerCase();
  const cleaned = raw.replace(/[^a-z0-9]/g, "");
  return cleaned.length > 0 ? cleaned : "png";
}

export interface ImageEditPaths {
  /** Workspace path to write the uploaded bytes to. */
  uploadPath: string;
  /** `src` reference to persist into the source, relative to the HTML file. */
  srcRef: string;
}

/**
 * Where to upload a swapped image and how to reference it from the edited file.
 * `id` is supplied by the caller (a uuid) so the result is deterministic + the
 * helper stays pure/testable.
 */
export function buildImageEditPaths(editedPath: string, fileName: string, id: string): ImageEditPaths {
  const ext = imageExtension(fileName);
  const srcRef = `${EDIT_ASSET_DIR}/${id}.${ext}`;
  const dir = dirOf(editedPath);
  return { uploadPath: dir ? `${dir}/${srcRef}` : srcRef, srcRef };
}
