/**
 * Why a workspace file could not be shown, in the person's words.
 *
 * One owner for the kind and its phrase. The server's own miss reason is
 * deliberately not reused here: it names states the server cannot tell apart
 * — a file that is not on disk yet is reported as a closed workspace — so the
 * client does not repeat a claim it cannot back.
 *
 * The phrases carry no path, no server body and no raw error message.
 */
export type WorkspaceFailureKind =
  | "not_found"
  | "unauthorized"
  | "forbidden"
  | "unavailable"
  | "transient"
  | "load_failed";

const PHRASES: Record<WorkspaceFailureKind, string> = {
  not_found: "This file isn't in the project.",
  unauthorized: "Your session expired.",
  forbidden: "You don't have access to this file.",
  unavailable: "This file isn't available.",
  transient: "This file didn't load in time.",
  load_failed: "This file was found but couldn't be loaded.",
};

/** A 403 is an access decision: a fresh probe would be denied the same way. */
const NO_RETRY: ReadonlySet<WorkspaceFailureKind> = new Set<WorkspaceFailureKind>(["forbidden"]);

export function workspaceFailurePhrase(kind: WorkspaceFailureKind): string {
  return PHRASES[kind];
}

export function workspaceFailureAllowsRetry(kind: WorkspaceFailureKind): boolean {
  return !NO_RETRY.has(kind);
}
