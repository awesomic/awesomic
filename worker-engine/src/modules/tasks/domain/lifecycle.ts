/**
 * The rules a task lifecycle action follows, independent of storage and HTTP: what blocks it, and
 * whether the state it was previewed against still holds.
 */

import { ConflictError, ValidationError } from "@/shared/errors.ts";
import type { TaskActivity, TaskKind } from "./task.ts";

type TaskLifecycleAction = "rename" | "archive" | "restore";

/** Why an action cannot run: a stable code and a sentence that says what to do instead. */
export interface TaskBlocker {
  code:
    | "already_archived"
    | "not_archived"
    | "same_title"
    | "work_running"
    | "marketplace_title"
    | "marketplace_unavailable";
  message: string;
}

/** The facts a lifecycle action decides on. */
export interface TaskLifecycleFacts {
  id: string;
  title: string | null;
  kind: TaskKind;
  archived: boolean;
  project: { id: string; name: string; status: string } | null;
  activity: TaskActivity;
}

/** What the preview showed. Executing against anything else is refused: preview again. */
export interface ExpectedTaskState {
  title: string | null;
  archived: boolean;
}

/** What a previewed action would do to the task, and what stops it. */
export interface TaskActionPreview {
  task: TaskLifecycleFacts;
  changes: Array<{ field: "title" | "archived"; from: string | boolean | null; to: string | boolean }>;
  /** What else happens, and what explicitly stays as it is. */
  effects: string[];
  blockers: TaskBlocker[];
  /** Send back on execute; a task that no longer matches is refused. */
  expected: ExpectedTaskState;
}

/** A title as the product's PATCH /tasks/:id stores it: a trimmed, non-empty string. */
export function normalizeTaskTitle(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new ValidationError("title must be a non-empty string", { title: "must be a non-empty string" });
  }
  return raw.trim();
}

/** Every blocker for a previewed action. */
export function taskActionBlockers(
  task: TaskLifecycleFacts,
  action: TaskLifecycleAction,
  newTitle?: string,
): TaskBlocker[] {
  const blockers: TaskBlocker[] = [];
  if (action === "archive" && task.archived) {
    blockers.push({ code: "already_archived", message: "This task is already archived. Restore it instead." });
  }
  if (action === "archive" && task.activity !== "idle") {
    // Archiving never stops work: the person (or the agent) finishes or stops the turn first.
    blockers.push({
      code: "work_running",
      message:
        task.activity === "needs_user"
          ? "The agent is waiting for an answer in this chat. Answer or stop it in the chat first, then archive."
          : "The agent is still working in this chat. Wait for the turn to finish or stop it in the chat, then archive.",
    });
  }
  if (action === "restore" && !task.archived) {
    blockers.push({ code: "not_archived", message: "This task is not archived, so there is nothing to restore." });
  }
  if (action === "rename" && task.kind === "human_task") {
    // The Marketplace sync writes a Human task's title on every update (`marketplace/integration.ts`).
    blockers.push({
      code: "marketplace_title",
      message: "This Human task's title comes from Marketplace and the next sync replaces it. Rename it there.",
    });
  }
  if (action === "rename" && newTitle === task.title) {
    blockers.push({ code: "same_title", message: "The task already has this title. Enter a different one." });
  }
  return blockers;
}

/** Refuses an execute whose preview no longer matches the task. */
export function assertPreviewStillCurrent(task: TaskLifecycleFacts, expected: ExpectedTaskState): void {
  const changed: string[] = [];
  if (task.title !== expected.title) changed.push(`its title is now "${task.title ?? ""}"`);
  if (task.archived !== expected.archived) changed.push(task.archived ? "it is now archived" : "it is now active");
  if (changed.length > 0) {
    throw new ConflictError(`The task changed after the preview (${changed.join(", ")}). Preview again.`);
  }
}

/** Refuses an execute that a blocker stops; nothing has changed yet. */
export function assertNotBlocked(blockers: readonly TaskBlocker[]): void {
  if (blockers.length > 0) throw new ConflictError(blockers.map((blocker) => blocker.message).join(" "));
}
