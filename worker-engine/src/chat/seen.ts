import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ChatAccessSeed } from "@/projects/chat-access.ts";
import type { ChatDetail } from "@/shared/types/chat-v1.ts";

/** Receipt comparison uses the latest authored people message, never the chat activity clock. */
export async function getChatSeen(
  pool: Pick<PgPool, "query">,
  ctx: AuthContext,
  chatId: string,
  chat: ChatAccessSeed,
): Promise<ChatDetail["seen"]> {
  if (chat.kind !== "dm" && chat.kind !== "group_chat") return null;
  const count = (
    await pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM task_members WHERE task_id=$1 AND left_at IS NULL",
      [chatId],
    )
  ).rows[0];
  if (chat.kind === "group_chat" && Number(count?.count ?? 0) >= 20) return null;
  const message = (
    await pool.query<{ id: string; created_at: Date }>(
      `SELECT id,created_at FROM chat_messages WHERE task_id=$1 AND author_user_id=$2 AND kind='message' AND deleted_at IS NULL ORDER BY created_at DESC,id DESC LIMIT 1`,
      [chatId, ctx.userId],
    )
  ).rows[0];
  if (!message) return null;
  const readers = await pool.query<{ user_id: string }>(
    `SELECT member.user_id FROM task_members member JOIN chat_read_receipts receipt ON receipt.task_id=member.task_id AND receipt.user_id=member.user_id WHERE member.task_id=$1 AND member.user_id<>$2 AND member.left_at IS NULL AND receipt.last_read_activity_at >= $3::timestamptz ORDER BY member.user_id`,
    [chatId, ctx.userId, message.created_at],
  );
  return readers.rows.length ? { message_id: message.id, user_ids: readers.rows.map((row) => row.user_id) } : null;
}
