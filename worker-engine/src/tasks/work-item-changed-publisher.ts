import type Redis from "ioredis";
import type { PgPool } from "@/db/pool.ts";
import { publishUserEvent } from "@/events/user-event-bus.ts";
import type { WorkItemChangedEvent } from "@/shared/types/chat-v1.ts";
import { workItemVisibleToUserSql } from "./work-item-visibility.ts";

/** Uses the existing per-user stream; only canonical visible recipients get this identifier hint. */
export function createWorkItemChangedPublisher(pool: Pick<PgPool, "query">, redis: Pick<Redis, "publish">) {
  return async (workItemId: string, operation: WorkItemChangedEvent["operation"]) => {
    // This is a fixed internal SQL identifier, never caller-selected SQL.
    const visible = workItemVisibleToUserSql("wi", "$2").replaceAll("$2", "candidate.user_id");
    const recipients = await pool.query<{ user_id: string }>(
      `WITH target AS MATERIALIZED (
      SELECT id,team_id,project_id,created_by,assignee_user_id FROM work_items WHERE id=$1
    ), candidates AS (
      SELECT m.user_id FROM memberships m JOIN target t ON t.team_id=m.team_id
      UNION SELECT pc.user_id FROM project_collaborators pc JOIN target t ON t.project_id=pc.project_id
      UNION SELECT created_by FROM target WHERE created_by IS NOT NULL
      UNION SELECT assignee_user_id FROM target WHERE assignee_user_id IS NOT NULL
      UNION SELECT tm.user_id FROM task_members tm JOIN work_item_chats link ON link.chat_id=tm.task_id
        JOIN target t ON t.id=link.work_item_id WHERE link.role='primary' AND link.unlinked_at IS NULL AND tm.left_at IS NULL
    ) SELECT candidate.user_id FROM candidates candidate JOIN work_items wi ON wi.id=$1 WHERE ${visible}`,
      [workItemId],
    );
    await Promise.all(
      recipients.rows.map(async ({ user_id }) => {
        await publishUserEvent(redis, user_id, {
          type: "work_item_changed",
          payload: { work_item_id: workItemId, operation },
        });
        await publishUserEvent(redis, user_id, { type: "badges_stale", payload: {} });
      }),
    );
  };
}
