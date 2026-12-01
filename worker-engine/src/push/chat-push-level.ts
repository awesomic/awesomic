import type { PgPool } from "@/db/pool.ts";
export type ChatPushLevel = "all" | "mentions" | "off";
export function effectiveChatPushLevel(
  kind: string,
  override: ChatPushLevel | null,
  groupDefault: ChatPushLevel,
): ChatPushLevel {
  return override ?? (kind === "dm" || kind === "agent" ? "all" : groupDefault);
}
/** Fixed SQL identifiers/placeholders only; callers never supply user-controlled SQL. Threads inherit their parent. */
export function chatPushLevelSql(chatAlias: string, userSql: string): string {
  return `(SELECT COALESCE(pref.level,CASE WHEN root.kind IN ('dm','agent') THEN 'all' ELSE notify_user.chat_push_default END,'all') FROM tasks root JOIN users notify_user ON notify_user.id=${userSql} LEFT JOIN chat_notification_prefs pref ON pref.chat_id=root.id AND pref.user_id=notify_user.id WHERE root.id=CASE WHEN ${chatAlias}.kind='thread' THEN ${chatAlias}.parent_task_id ELSE ${chatAlias}.id END)`;
}
export async function getChatPushLevel(
  pool: Pick<PgPool, "query">,
  userId: string,
  chatId: string,
): Promise<{
  level: ChatPushLevel;
  is_default: boolean;
  default_level: ChatPushLevel;
  root_id: string;
  kind: string;
} | null> {
  const row =
    (
      await pool.query<{
        level: ChatPushLevel;
        is_default: boolean;
        default_level: ChatPushLevel;
        root_id: string;
        kind: string;
      }>(
        `SELECT COALESCE(pref.level,CASE WHEN root.kind IN ('dm','agent') THEN 'all' ELSE u.chat_push_default END) level,pref.user_id IS NULL is_default,CASE WHEN root.kind IN ('dm','agent') THEN 'all' ELSE u.chat_push_default END default_level,root.id root_id,root.kind FROM tasks t JOIN tasks root ON root.id=CASE WHEN t.kind='thread' THEN t.parent_task_id ELSE t.id END JOIN users u ON u.id=$1 LEFT JOIN chat_notification_prefs pref ON pref.user_id=u.id AND pref.chat_id=root.id WHERE t.id=$2`,
        [userId, chatId],
      )
    ).rows[0] ?? null;
  return row
    ? { ...row, level: effectiveChatPushLevel(row.kind, row.is_default ? null : row.level, row.default_level) }
    : null;
}
export function chatPushAllowed(input: {
  kind: string;
  level: ChatPushLevel;
  event: "message" | "mention" | "system" | "needs_input" | "failed" | "finished";
  isTurnAuthor?: boolean;
}): boolean {
  const { kind, level, event, isTurnAuthor = false } = input;
  if (event === "system") return false;
  if (kind === "thread" && ["needs_input", "failed", "finished"].includes(event))
    return level === "all" || (isTurnAuthor && (level === "mentions" || event === "needs_input"));
  if (level === "off") return false;
  if (event === "message") return level === "all";
  return true;
}
