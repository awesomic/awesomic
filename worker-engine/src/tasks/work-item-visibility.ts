import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { chatVisibleToUserSql, projectVisibleToChatUserSql } from "@/projects/chat-access.ts";

/** A related link never grants visibility. Only project, assignee, or primary chat does. */
export function workItemVisibleToUserSql(alias: string, userParam: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias) || !/^\$[1-9][0-9]*$/.test(userParam))
    throw new Error("Work-item visibility requires a trusted alias and bound user parameter");
  return `(${projectVisibleToChatUserSql(`${alias}.project_id`, userParam)}
    OR ${alias}.assignee_user_id=${userParam}::uuid
    OR EXISTS(SELECT 1 FROM work_item_chats wi_link JOIN tasks wi_chat ON wi_chat.id=wi_link.chat_id
      WHERE wi_link.work_item_id=${alias}.id AND wi_link.role='primary' AND wi_link.unlinked_at IS NULL
      AND wi_chat.archived_at IS NULL AND ${chatVisibleToUserSql("wi_chat", userParam)}))`;
}
export async function canSeeWorkItem(
  pool: Pick<PgPool, "query">,
  item: { id: string },
  ctx: AuthContext,
): Promise<boolean> {
  return (
    (
      await pool.query(`SELECT 1 FROM work_items wi WHERE wi.id=$1 AND ${workItemVisibleToUserSql("wi", "$2")}`, [
        item.id,
        ctx.userId,
      ])
    ).rows.length > 0
  );
}
