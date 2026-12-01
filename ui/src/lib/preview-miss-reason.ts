/**
 * Why a workspace-file open found nothing, and what to tell the user.
 *
 * Mirrors the wire enum in `worker-engine/src/api/routes/agent-cwd-miss-reason.ts`,
 * which the read route puts in the 404 body. Both lists are pinned together by
 * `__tests__/preview-miss-reason.test.ts`.
 *
 * Every miss used to render the same sentence — "Couldn't open index.html: file
 * not found." — for five different states, including the common one where the
 * agent's workspace was simply torn down between sessions and the file was
 * never lost at all. That single string sent users looking for a file they
 * still had, and told them nothing about whether waiting or reopening the task
 * would help.
 */

/** Wire values; mirrors the server enum exactly. */
export const PREVIEW_MISS_REASONS = [
  "workspace_gone_no_durable_copy",
  "session_has_no_project",
  "durable_copy_ambiguous",
  "durable_copy_not_readable",
  "durable_blob_missing",
  "not_in_project_files",
] as const;

export type PreviewMissReason = (typeof PREVIEW_MISS_REASONS)[number];

const PREVIEW_MISS_REASON_VALUES = new Set<string>(PREVIEW_MISS_REASONS);

/**
 * Narrow an unknown 404 `reason` to the closed set.
 *
 * Returns null for an absent or unrecognized value, which is the expected
 * reading of a response from an older worker: the caller falls back to the
 * generic sentence rather than showing a raw enum identifier.
 */
export function parsePreviewMissReason(value: unknown): PreviewMissReason | null {
  return typeof value === "string" && PREVIEW_MISS_REASON_VALUES.has(value) ? (value as PreviewMissReason) : null;
}

/**
 * One sentence for the user, in product words.
 *
 * Each string names what happened and what to do next. No enum identifier and
 * no internal noun ("durable row", "provenance", "blob") reaches the screen.
 */
export function previewMissMessage(path: string, reason: PreviewMissReason | null): string {
  switch (reason) {
    case "workspace_gone_no_durable_copy":
      return `Couldn't open ${path}: this chat's workspace has been closed and the file wasn't saved to the project. Ask the agent to recreate it.`;
    case "session_has_no_project":
      return `Couldn't open ${path}: this chat isn't linked to a project, so its files can't be reopened after the workspace closes.`;
    case "durable_copy_ambiguous":
      return `Couldn't open ${path}: the project has more than one file saved at this path. Rename one of them and try again.`;
    case "durable_copy_not_readable":
      return `Couldn't open ${path}: the saved copy can't be served from this chat. Ask the agent to write the file again.`;
    case "durable_blob_missing":
      return `Couldn't open ${path}: the saved copy's contents are gone. Ask the agent to recreate the file.`;
    case "not_in_project_files":
      return `Couldn't open ${path}: the project has no file at this path. Ask the agent where it saved the file.`;
    default:
      return `Couldn't open ${path}: file not found.`;
  }
}
