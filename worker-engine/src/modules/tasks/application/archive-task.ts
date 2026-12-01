/**
 * Archive an agent chat or Human task from Operations. The chat page's archive and the agent's
 * `archive_chats` make the same write (`markTaskArchived`); a person's task takes the caller's
 * `write` instead. Operations adds the preview and the running-work refusal: archiving never stops a turn.
 */

import type { PgPool } from "@/db/pool.ts";
import {
  assertNotBlocked,
  assertPreviewStillCurrent,
  type ExpectedTaskState,
  type TaskActionPreview,
  taskActionBlockers,
} from "../domain/lifecycle.ts";
import type { TaskQueryable } from "../infra/task-repository.ts";
import { inLockedTask, markTaskArchived, readTaskLifecycleFacts } from "./task-lifecycle.ts";

export async function previewArchiveTask(pool: PgPool, taskId: string): Promise<TaskActionPreview | null> {
  const task = await readTaskLifecycleFacts(pool, taskId);
  if (!task) return null;
  return {
    task,
    changes: [{ field: "archived", from: task.archived, to: true }],
    effects: [
      "The task leaves its project's lists for everyone; its transcript, files and child chats stay as they are.",
    ],
    blockers: taskActionBlockers(task, "archive"),
    expected: { title: task.title, archived: task.archived },
  };
}

/** `write` replaces the plain chat write for a person's task, which also changes its Marketplace side. */
export type TaskArchiveWrite = (db: TaskQueryable) => Promise<void>;

export async function archiveTask(
  pool: PgPool,
  input: { taskId: string; expected: ExpectedTaskState; write?: TaskArchiveWrite | undefined },
): Promise<void> {
  await inLockedTask(pool, input.taskId, async (db, task) => {
    assertPreviewStillCurrent(task, input.expected);
    assertNotBlocked(taskActionBlockers(task, "archive"));
    await (input.write ? input.write(db) : markTaskArchived(db, input.taskId));
  });
}
