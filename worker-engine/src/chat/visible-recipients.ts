import type { PgPool } from "@/db/pool.ts";
import { chatVisibleToUserSql } from "@/projects/chat-access.ts";
export interface VisibleChatRecipient {
  user_id: string;
  is_member: boolean;
}
/** One canonical visibility check over the entire candidate set, shared by hints and push. */
export async function visibleChatRecipients(
  pool: Pick<PgPool, "query">,
  chatId: string,
  knownKind?: string,
): Promise<VisibleChatRecipient[]> {
  // Fixed server-owned SQL identifier; never a caller-selected user expression.
  const visible = chatVisibleToUserSql("t", "$2", knownKind).replaceAll("$2", "candidate.user_id");
  return (
    await pool.query<VisibleChatRecipient>(
      `WITH target AS MATERIALIZED (
      SELECT id,parent_task_id,kind,created_by,assigned_to FROM tasks WHERE id=$1
    ), members AS MATERIALIZED (
      SELECT user_id FROM task_members WHERE left_at IS NULL AND task_id IN (
        SELECT id FROM target UNION SELECT parent_task_id FROM target WHERE kind='thread'
      )
    ), candidates AS (
      SELECT user_id FROM members
      UNION SELECT created_by FROM target WHERE created_by IS NOT NULL
      UNION SELECT assigned_to FROM target WHERE assigned_to IS NOT NULL
      UNION SELECT user_id FROM task_notification_followers WHERE task_id=$1 AND following
    ) SELECT candidate.user_id,EXISTS(SELECT 1 FROM members member WHERE member.user_id=candidate.user_id) AS is_member
      FROM candidates candidate JOIN tasks t ON t.id=$1 WHERE ${visible}`,
      [chatId],
    )
  ).rows;
}
