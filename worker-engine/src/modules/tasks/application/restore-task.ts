/**
 * Restore an archived agent chat or Human task from Operations: the chat page's unarchive makes
 * the same write (`markTaskRestored`); a person's task takes the caller's `write` instead.
 */

import type { PgPool } from "@/db/pool.ts";
import {
  assertNotBlocked,
  assertPreviewStillCurrent,
  type ExpectedTaskState,
  type TaskActionPreview,
  taskActionBlockers,
} from "../domain/lifecycle.ts";
import type { TaskArchiveWrite } from "./archive-task.ts";
import { inLockedTask, markTaskRestored, readTaskLifecycleFacts } from "./task-lifecycle.ts";

export async function previewRestoreTask(pool: PgPool, taskId: string): Promise<TaskActionPreview | null> {
  const task = await readTaskLifecycleFacts(pool, taskId);
  if (!task) return null;
  return {
    task,
    changes: [{ field: "archived", from: task.archived, to: false }],
    effects: [
      "The task comes back to its project's lists with its transcript, files and child chats as they were.",
      ...(task.project?.status === "archived"
        ? [`Its project ${task.project.name} is archived: the task stays out of reach until the project is restored.`]
        : []),
    ],
    blockers: taskActionBlockers(task, "restore"),
    expected: { title: task.title, archived: task.archived },
  };
}

export async function restoreTask(
  pool: PgPool,
  input: { taskId: string; expected: ExpectedTaskState; write?: TaskArchiveWrite | undefined },
): Promise<void> {
  await inLockedTask(pool, input.taskId, async (db, task) => {
    assertPreviewStillCurrent(task, input.expected);
    assertNotBlocked(taskActionBlockers(task, "restore"));
    await (input.write ? input.write(db) : markTaskRestored(db, input.taskId));
  });
}
