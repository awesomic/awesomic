/**
 * User-facing copy for the ways a Files/folders mutation can be refused.
 *
 * The backend answers with several distinct shapes, and the raw `message` of
 * each is written for an operator, not for the person who just pressed Rename.
 * Every one of them used to reach the toast verbatim ("Files and folders are
 * read-only while shared workspace mode is enabled"), so this maps the codes we
 * actually emit onto one short sentence each. An unmapped code keeps the
 * backend's own message, so a refusal we have not seen yet still says something
 * — only a throw that carries no message at all degrades to "unknown".
 *
 * Codes are produced by:
 *   PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE  workspace-project-rollout-state.ts
 *   PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED   workspace-project-rollout-state.ts
 *   NOT_FOUND                                     canvas.ts, files.ts, folders.ts
 *   FILE_RESTORE_CONFLICT (+ reason)              files-mutation-handlers.ts
 *   WORKSPACE_LIFECYCLE_PARTIAL_STATE             files-mutation-handlers.ts
 *   FORBIDDEN / PROJECT_WORKSPACE_ROLLOUT_*       projects.ts — FORBIDDEN on any
 *                                                 route the caller may not use,
 *                                                 ROLLOUT_* when a project's
 *                                                 migration state forbids it
 * plus the text editor's version conflict, which carries no `code` at all.
 */

/**
 * A copy could not read its source bytes. The HTTP status stays on the error for
 * diagnostics but out of `message`, so the toast reads "Couldn't copy file:
 * Couldn't read source file" instead of ending in a bare "(500)".
 */
export class SourceReadError extends Error {
  status: number;

  constructor(status: number) {
    super("Couldn't read source file");
    this.name = "SourceReadError";
    this.status = status;
  }
}

/** Why a soft-deleted file could not be brought back. */
const RESTORE_REASONS: Record<string, string> = {
  active_name_collision: "another file already uses that name here",
  existing_workspace_path: "that path is already taken in the project",
  expired_tombstone: "the deleted copy has already been cleared out",
  parent_folder_deleted: "the folder it lived in was deleted too",
  stale_tombstone: "it was already restored or deleted again",
};

/**
 * The production upload path sits behind an edge proxy that refuses request
 * bodies over 100 MiB — 104,857,600 bytes pass, 104,857,601 do not (measured
 * to the byte, 2026-09-07). It answers with an HTML 413, so no `code` or
 * `message` field exists to map, and the raw ApiError text is the bare
 * `API error 413`. The worker's own `{error: "payload_too_large"}` refusal
 * reaches the user the same way, and means the same thing to them.
 *
 * Deliberately does not claim the file itself is over the limit: a file the
 * user saw as 6.6 MB was declared to the server as 153 MB, and that
 * discrepancy is a separate, still-unexplained client-side defect.
 */
export const UPLOAD_TOO_LARGE_MESSAGE =
  "Upload rejected because the request was too large. A request over 100 MiB (about 105 MB) cannot currently complete through this path. Try exporting or compressing the file, then upload it again.";

export const HTTP_PAYLOAD_TOO_LARGE = 413;

const CODE_MESSAGES: Record<string, string> = {
  NOT_FOUND: "it is no longer on the server — reload the page and try again",
  PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE:
    "this project's files are managed in chat — an admin can switch the Files page to editable in project settings",
  PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED: "the project is being migrated right now — try again in a moment",
  WORKSPACE_LIFECYCLE_PARTIAL_STATE: "the change was only half applied — reload the page to see the real state",
  // A permission that changed between rendering the control and pressing it, or
  // a route only a platform admin may call.
  FORBIDDEN: "this needs platform admin access",
  PROJECT_WORKSPACE_ROLLOUT_NOT_APPLIED:
    "this project has not finished its workspace migration, so it cannot be switched back to chat-managed files",
  PROJECT_WORKSPACE_ROLLOUT_OPERATION_ACTIVE:
    "a workspace migration is running on this project — wait for it to finish and try again",
  PROJECT_WORKSPACE_ROLLOUT_PLAN_BLOCKED:
    "the project's files changed since the migration was planned — reload and try again",
  PROJECT_WORKSPACE_ROLLOUT_CONFLICT: "someone else changed this project's workspace state — reload and try again",
  // The server refuses the flag flip while a turn is executing, inside the
  // transaction that performs it. This is the refusal an admin is most likely to
  // meet, so it names the wait rather than the state machine.
  PROJECT_WORKSPACE_ROLLOUT_NOT_DRAINED: "a chat in this project is mid-answer — wait for it to finish and try again",
};

function readBody(err: unknown): Record<string, unknown> | null {
  if (!err || typeof err !== "object") return null;
  const body = (err as { body?: unknown }).body;
  return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
}

/**
 * Own-property lookup. Plain `map[key]` truthiness would index the prototype
 * chain, so a backend `code: "constructor"` rendered a native function body into
 * a toast — the declared return type said `string`, the runtime value did not.
 */
function ownEntry(map: Record<string, string>, key: string | null): string | null {
  if (key === null || !Object.hasOwn(map, key)) return null;
  const value = map[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readString(source: Record<string, unknown> | null, key: string): string | null {
  const value = source?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Thrown by the upload transport (`api/files.ts`) when the request body was
 * refused as too large, so no call site has to recognise a bare 413 itself.
 * Its `message` is already the user-facing sentence, which is what
 * `describeProjectFilesError` returns for any Error it cannot map.
 */
export class UploadTooLargeError extends Error {
  readonly status = HTTP_PAYLOAD_TOO_LARGE;
  constructor() {
    super(UPLOAD_TOO_LARGE_MESSAGE);
    this.name = "UploadTooLargeError";
  }
}

/**
 * The one place the upload transport decides a failure is an over-limit
 * refusal. Keeping it here — rather than at each of the six byte-sending call
 * sites — means a seventh cannot be added without it.
 */
export function normalizeUploadTransportError(err: unknown): unknown {
  return (err as { status?: unknown } | null)?.status === HTTP_PAYLOAD_TOO_LARGE ? new UploadTooLargeError() : err;
}

/**
 * One short sentence explaining a failed Files/folders mutation, meant to be
 * appended after an action prefix ("Couldn't rename file: …").
 */
export function describeProjectFilesError(err: unknown): string {
  const body = readBody(err);
  const code = readString(body, "code");

  if (code === "FILE_RESTORE_CONFLICT") {
    return (
      ownEntry(RESTORE_REASONS, readString(body, "reason")) ?? "something already took its place since it was deleted"
    );
  }
  const mapped = ownEntry(CODE_MESSAGES, code);
  if (mapped) return mapped;

  // The text editor's save endpoint answers `{ error: "conflict", current_version_id }`
  // with no `code`, so it has to be matched on shape rather than on a code.
  const status = (err as { status?: unknown } | null)?.status;
  if (status === 409 && readString(body, "error") === "conflict") {
    return "the file changed somewhere else — reload it before saving again";
  }

  if (err instanceof Error && err.message.length > 0) return err.message;
  return "unknown";
}
