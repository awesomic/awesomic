/**
 * The rules a project lifecycle action follows, independent of storage and HTTP: what blocks it,
 * and whether the state it was previewed against still holds.
 */

import { ConflictError } from "@/shared/errors.ts";
import type { ProjectKind, ProjectStatus } from "./project.ts";

type ProjectLifecycleAction = "rename" | "archive" | "restore";

/** Why an action cannot run: a stable code and a sentence that says what to do instead. */
export interface ProjectBlocker {
  code:
    | "inbox_project"
    | "already_archived"
    | "not_archived"
    | "same_name"
    | "team_not_found"
    | "owner_not_found"
    | "owner_not_member";
  message: string;
}

/** The facts a lifecycle action decides on. */
export interface ProjectLifecycleFacts {
  id: string;
  teamId: string;
  name: string;
  kind: ProjectKind;
  status: ProjectStatus;
}

/** What the preview showed. Executing against anything else is refused: preview again. */
export interface ExpectedProjectState {
  name: string;
  status: ProjectStatus;
}

/** What a previewed action would do to the project, and what stops it. */
export interface ProjectActionPreview {
  project: ProjectLifecycleFacts;
  changes: Array<{ field: "name" | "status"; from: string; to: string }>;
  /** What else happens, and what explicitly stays as it is. */
  effects: string[];
  blockers: ProjectBlocker[];
  /** Send back on execute; a project that no longer matches is refused. */
  expected: ExpectedProjectState;
}

/** Who the project activity feed names for a change, and where it came from. */
export interface ProjectActivityActor {
  actorUserId: string | null;
  /** Set for Operations, so the team's activity feed says an Awesomic admin made the change. */
  source?: "admin_operations";
}

/**
 * The Inbox (`kind = 'inbox'`, one per team, made by the teams trigger) is the only protected
 * project the product knows: it holds the team's chats that belong to no project, and the
 * product refuses to modify it (PATCH) or archive it (DELETE).
 */
const INBOX_BLOCKER: ProjectBlocker = {
  code: "inbox_project",
  message:
    "This is the team's Inbox (Default Project): it holds the chats that belong to no project, so it cannot be renamed or archived.",
};

/** Every blocker for a previewed action, the product's own rule first. */
export function projectActionBlockers(
  project: ProjectLifecycleFacts,
  action: ProjectLifecycleAction,
  newName?: string,
): ProjectBlocker[] {
  const blockers: ProjectBlocker[] = [];
  if (project.kind === "inbox" && action !== "restore") blockers.push(INBOX_BLOCKER);
  if (action === "archive" && project.status === "archived") {
    blockers.push({ code: "already_archived", message: "This project is already archived. Restore it instead." });
  }
  if (action === "restore" && project.status !== "archived") {
    blockers.push({ code: "not_archived", message: "This project is not archived, so there is nothing to restore." });
  }
  if (action === "rename" && newName === project.name) {
    blockers.push({ code: "same_name", message: "The project already has this name. Enter a different one." });
  }
  return blockers;
}

/** The product's rule alone, for callers that never preview (the customer DELETE re-archives freely). */
export function isProtectedProject(project: Pick<ProjectLifecycleFacts, "kind">): boolean {
  return project.kind === "inbox";
}

/** Refuses an execute whose preview no longer matches the project. */
export function assertPreviewStillCurrent(project: ProjectLifecycleFacts, expected: ExpectedProjectState): void {
  const changed: string[] = [];
  if (project.name !== expected.name) changed.push(`its name is now "${project.name}"`);
  if (project.status !== expected.status) changed.push(`it is now ${project.status}`);
  if (changed.length > 0) {
    throw new ConflictError(`The project changed after the preview (${changed.join(", ")}). Preview again.`);
  }
}

/** Refuses an execute that a blocker stops; nothing has changed yet. */
export function assertNotBlocked(blockers: readonly ProjectBlocker[]): void {
  if (blockers.length > 0) throw new ConflictError(blockers.map((blocker) => blocker.message).join(" "));
}
