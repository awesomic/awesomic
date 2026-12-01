/**
 * Rename an agent chat from Operations, as a person renames it (PATCH /tasks/:id, `api/task-db.ts`
 * `update`): the same title rule, `title_locked` set so the auto-titler keeps it, and the primary
 * work item's title synced in the same transaction (`syncLegacyTaskWorkItem`).
 */

import type { PgPool } from "@/db/pool.ts";
import { syncLegacyTaskWorkItem } from "@/tasks/work-item-dual-write.ts";
import {
  assertNotBlocked,
  assertPreviewStillCurrent,
  type ExpectedTaskState,
  normalizeTaskTitle,
  type TaskActionPreview,
  taskActionBlockers,
} from "../domain/lifecycle.ts";
import { writeTaskTitle } from "../infra/task-repository.ts";
import { inLockedTask, readTaskLifecycleFacts } from "./task-lifecycle.ts";

export async function previewRenameTask(
  pool: PgPool,
  taskId: string,
  rawTitle: unknown,
): Promise<TaskActionPreview | null> {
  const title = normalizeTaskTitle(rawTitle);
  const task = await readTaskLifecycleFacts(pool, taskId);
  if (!task) return null;
  return {
    task,
    changes: [{ field: "title", from: task.title, to: title }],
    effects: [
      "Only the title changes, for everyone in the chat, and automatic titles stop replacing it, as after a rename by a person.",
    ],
    blockers: taskActionBlockers(task, "rename", title),
    expected: { title: task.title, archived: task.archived },
  };
}

/** Renames the task; returns the stored title. */
export async function renameTask(
  pool: PgPool,
  input: { taskId: string; title: unknown; expected: ExpectedTaskState },
): Promise<string> {
  const title = normalizeTaskTitle(input.title);
  await inLockedTask(pool, input.taskId, async (db, task) => {
    assertPreviewStillCurrent(task, input.expected);
    assertNotBlocked(taskActionBlockers(task, "rename", title));
    await writeTaskTitle(db, input.taskId, title);
    await syncLegacyTaskWorkItem(db, input.taskId, null, { stage: false, personStage: true });
  });
  return title;
}
