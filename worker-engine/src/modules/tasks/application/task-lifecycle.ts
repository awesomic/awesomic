/**
 * What every task lifecycle write shares, for the product's chat routes and Operations alike: the
 * archive and restore writes, and the locked facts a previewed action decides on.
 *
 * These writes touch a chat's `archived_at` stamp only. A person's task (talent, match or
 * teammate) archives through `marketplace/human-archive-route-entries.ts`, which also moves its
 * work item and its Marketplace side. The product sends no live event for either.
 */

import type { PgPool } from "@/db/pool.ts";
import { chatActivity } from "@/projects/chat-activity.ts";
import { NotFoundError } from "@/shared/errors.ts";
import { withWorkItemTransaction } from "@/tasks/work-item-dual-write.ts";
import type { TaskLifecycleFacts } from "../domain/lifecycle.ts";
import {
  archiveTaskRow,
  findTaskLifecycleRow,
  lockTaskRow,
  restoreTaskRow,
  type TaskQueryable,
} from "../infra/task-repository.ts";

/** The chat page's archive, the agent's `archive_chats` and Operations all archive through this. */
export async function markTaskArchived(db: TaskQueryable, taskId: string): Promise<void> {
  await archiveTaskRow(db, taskId);
}

/** The chat page's unarchive and Operations restore through this. */
export async function markTaskRestored(db: TaskQueryable, taskId: string): Promise<void> {
  await restoreTaskRow(db, taskId);
}

/** The task's lifecycle facts, or null when there is no such agent chat or Human task. */
export async function readTaskLifecycleFacts(db: TaskQueryable, taskId: string): Promise<TaskLifecycleFacts | null> {
  const row = await findTaskLifecycleRow(db, taskId);
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    kind: row.kind,
    archived: row.archived,
    project:
      row.project_id && row.project_name && row.project_status
        ? { id: row.project_id, name: row.project_name, status: row.project_status }
        : null,
    activity: chatActivity(row.session_status, row.delivery_pending === true),
  };
}

/**
 * Runs `work` in one transaction (the work item writes' own) on the task's locked row and its
 * facts read under that lock, so an action decides on the state it writes over.
 */
export async function inLockedTask<T>(
  pool: PgPool,
  taskId: string,
  work: (db: TaskQueryable, facts: TaskLifecycleFacts) => Promise<T>,
): Promise<T> {
  return withWorkItemTransaction(pool, async (db) => {
    if (!(await lockTaskRow(db, taskId))) throw new NotFoundError("task", taskId);
    const facts = await readTaskLifecycleFacts(db, taskId);
    if (!facts) throw new NotFoundError("task", taskId);
    return work(db, facts);
  });
}
