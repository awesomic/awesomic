import { chatActivity } from "@/projects/chat-activity.ts";
import type { TaskDetail, TaskHealthFacts, TaskParticipant } from "../domain/task.ts";
import {
  findMarketplaceChildren,
  findTaskDetail,
  findTaskHealthFacts,
  type TaskDetailRow,
  type TaskQueryable,
} from "../infra/task-repository.ts";

function participants(row: TaskDetailRow): TaskParticipant[] {
  const out: TaskParticipant[] = [];
  const add = (id: string | null, name: string | null, email: string | null, role: TaskParticipant["role"]) => {
    if (id && email && !out.some((p) => p.id === id && p.role === role)) out.push({ id, name, email, role });
  };
  add(row.creator_id, row.creator_name, row.creator_email, "creator");
  add(row.assignee_id, row.assignee_name, row.assignee_email, "assignee");
  add(row.talent_id, row.talent_name, row.talent_email, "talent");
  return out;
}

/**
 * Everything an admin needs to know about one agent chat or Human task, or null when there is
 * none (a conversation id included: Operations never reads one). The execution state (the task's
 * status and its current session's activity) and the Marketplace status are separate fields.
 */
export async function readTaskDetail(db: TaskQueryable, taskId: string): Promise<TaskDetail | null> {
  const found = await findTaskDetail(db, taskId);
  if (!found) return null;
  const { summary, row } = found;
  const isHumanTask = summary.kind === "human_task";
  const children =
    isHumanTask && row.marketplace_task_id ? await findMarketplaceChildren(db, row.marketplace_task_id, row.id) : [];
  const unavailable: string[] = [];
  // A Human task is a synced Marketplace task: a missing link row means the sync never wrote it.
  if (isHumanTask && !row.marketplace_task_id) unavailable.push("marketplace");
  return {
    ...summary,
    execution: {
      status: row.status,
      sessionStatus: row.session_status,
      activity: chatActivity(row.session_status, row.delivery_pending === true),
    },
    marketplace: {
      linked: row.marketplace_linked,
      marketplaceTaskId: row.marketplace_task_id,
      status: row.marketplace_status,
      archived: row.marketplace_archived,
    },
    parent:
      !isHumanTask && row.parent_id
        ? {
            id: row.parent_id,
            title: row.parent_title,
            kind: "human_task",
            lifecycle: row.parent_archived_at ? "archived" : "active",
          }
        : null,
    children,
    participants: participants(row),
    unavailable,
  };
}

/** The task's state, clock and sessions for the health checks; null when there is no such legacy task. */
export function readTaskHealthFacts(db: TaskQueryable, taskId: string): Promise<TaskHealthFacts | null> {
  return findTaskHealthFacts(db, taskId);
}
