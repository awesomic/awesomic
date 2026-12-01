import type { PgPool } from "@/db/pool.ts";
import { chatVisibleToUserSql } from "@/projects/chat-access.ts";
export interface ThreadPush {
  userId: string;
  url: string;
}
/** Current durable turn author wins over an older run-summary snapshot. */
export function threadTurnAuthorSql(taskAlias: string): string {
  return `COALESCE((SELECT author.id FROM agent_sessions s JOIN agent_messages m ON m.session_id=s.id JOIN users author ON author.id::text=m.content->'author'->>'id' WHERE s.task_id=${taskAlias}.id AND m.role='user' AND m.message_type IN ('message','agent_answer') AND m.subagent_id IS NULL ORDER BY s.created_at DESC,s.id DESC,m.seq DESC LIMIT 1),(SELECT r.turn_author_id FROM chat_run_summaries r WHERE r.task_id=${taskAlias}.id))`;
}
export async function loadThreadPushRecipients(pool: Pick<PgPool, "query">, threadId: string): Promise<ThreadPush[]> {
  const r = await pool.query<{ user_id: string; parent_id: string }>(
    `SELECT DISTINCT q.user_id,t.parent_task_id parent_id FROM (
      SELECT ${threadTurnAuthorSql("chat")} AS user_id FROM tasks chat WHERE chat.id=$1
      UNION SELECT user_id FROM task_notification_followers WHERE task_id=$1 AND following=true AND source='explicit'
    ) q JOIN tasks t ON t.id=$1 WHERE q.user_id IS NOT NULL AND t.kind='thread' AND t.archived_at IS NULL`,
    [threadId],
  );
  const recipients: ThreadPush[] = [];
  for (const row of r.rows) {
    const visible = await pool.query(`SELECT t.id FROM tasks t WHERE t.id=$1 AND ${chatVisibleToUserSql("t", "$2")}`, [
      threadId,
      row.user_id,
    ]);
    if (visible.rows.length)
      recipients.push({ userId: row.user_id, url: `/chats/${row.parent_id}?thread=${threadId}` });
  }
  return recipients;
}
