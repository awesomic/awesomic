import { isChatV1Enabled } from "@/chat/chat-v1-flag.ts";
import { visibleChatRecipients } from "@/chat/visible-recipients.ts";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import { focusedChatUsers } from "./chat-presence.ts";
import { createChatPushCoalescer, loadChatPushWindows } from "./chat-push-coalescer.ts";
import { type ChatPushLevel, chatPushAllowed, chatPushLevelSql } from "./chat-push-level.ts";
import type { TaskMentionNotifierDependencies } from "./task-mention-notifier.ts";
import {
  deliverTaskPushToRecipient,
  PUSH_READ_RECEIPT_FRESHNESS_MS,
  type TaskPushRecipientDependencies,
  type TaskPushToRecipient,
} from "./task-push-recipient.ts";
import { truncatePushLine } from "./task-settlement-payload.ts";

const log = createLogger("chat-message-notifier");
export interface NotifyChatMessageInput {
  chatId: string;
  messageId: string;
  authorUserId: string;
  mentionedUserIds: readonly string[];
  /** Server-computed snapshot shared with post-commit event fanout; never read from an HTTP body. */
  visibleMemberUserIds?: readonly string[];
}
export type ChatMessageNotify = (input: NotifyChatMessageInput) => Promise<void>;
/** Canonical access is rechecked at push time, independent from the post-commit hint snapshot. */
export async function chatPushRecipients(
  pool: Pick<PgPool, "query">,
  chatId: string,
  authorUserId: string,
): Promise<string[]> {
  return (await visibleChatRecipients(pool, chatId))
    .filter((row) => row.is_member && row.user_id !== authorUserId)
    .map((row) => row.user_id);
}
export function createChatMessageNotifier(
  deps: TaskMentionNotifierDependencies,
  deliver = deliverTaskPushToRecipient,
): { notifyChatMessage: ChatMessageNotify } {
  const now = deps.now ?? (() => new Date());
  const deliveryDeps: TaskPushRecipientDependencies = { ...deps, now, logger: deps.logger ?? log };
  const coalesce = createChatPushCoalescer({ pool: deps.pool, redis: deps.redis, now, schedule: deps.schedule });
  const notifyChatMessage: ChatMessageNotify = async (input) => {
    try {
      const result = await deps.pool.query<{
        kind: string;
        parent_task_id: string | null;
        title: string | null;
        team_id: string | null;
        feature_flags: unknown;
        author_name: string | null;
        created_at: Date | string;
      }>(
        `SELECT t.kind,t.parent_task_id,t.title,t.team_id,team.feature_flags,u.name AS author_name,m.created_at FROM tasks t JOIN chat_messages m ON m.task_id=t.id AND m.id=$2 AND m.author_user_id=$3 LEFT JOIN teams team ON team.id=t.team_id LEFT JOIN users u ON u.id=m.author_user_id WHERE t.id=$1 AND t.kind IN ('dm','group_chat','thread') AND m.kind='message' AND m.deleted_at IS NULL`,
        [input.chatId, input.messageId, input.authorUserId],
      );
      const chat = result.rows[0];
      if (!chat || !isChatV1Enabled(chat.feature_flags)) return;
      const mentioned = new Set(input.mentionedUserIds);
      const candidates = await chatPushRecipients(deps.pool, input.chatId, input.authorUserId);
      const policies = await deps.pool.query<{ user_id: string; level: ChatPushLevel }>(
        `SELECT u.id user_id, ${chatPushLevelSql("t", "u.id")} level FROM users u JOIN tasks t ON t.id=$1 WHERE u.id=ANY($2::uuid[])`,
        [input.chatId, candidates],
      );
      const recipients = policies.rows
        .filter((row) =>
          chatPushAllowed({
            kind: chat.kind,
            level: row.level,
            event: mentioned.has(row.user_id) ? "mention" : "message",
          }),
        )
        .map((row) => row.user_id);
      const readUsers = new Set<string>();
      try {
        const receipts = await deps.pool.query<{ user_id: string }>(
          `SELECT user_id FROM chat_read_receipts
          WHERE task_id=$1 AND user_id=ANY($2::uuid[]) AND viewed_at>$3::timestamptz
          AND last_read_activity_at>=$4::timestamptz`,
          [input.chatId, recipients, new Date(now().getTime() - PUSH_READ_RECEIPT_FRESHNESS_MS), chat.created_at],
        );
        for (const receipt of receipts.rows) readUsers.add(receipt.user_id);
      } catch {
        /* A missing receipt remains fail-open for notification delivery. */
      }
      const [focused, windows] = await Promise.all([
        focusedChatUsers(deps.redis, recipients, chat.parent_task_id ?? input.chatId),
        loadChatPushWindows(deps.pool, input.chatId, recipients),
      ]);
      const deliverRecipient = async (userId: string) => {
        if (userId === input.authorUserId || focused.has(userId)) return;
        const event = mentioned.has(userId) ? "mention" : "message";
        const transitionKey = `chat-message:${input.messageId}`;
        if (readUsers.has(userId)) {
          await deps.deliveryStore.recordDecision({
            userId,
            taskId: input.chatId,
            event,
            transitionKey,
            outcome: "suppressed_read",
            now: now(),
          });
          return;
        }
        const push: TaskPushToRecipient = {
          userId,
          taskId: input.chatId,
          teamId: chat.team_id,
          featureFlags: chat.feature_flags,
          event,
          transitionKey,
          content: (hide: boolean) => ({
            tag: input.chatId,
            title: hide ? "Awesomic" : truncatePushLine(chat.title ?? "New message"),
            body: hide
              ? "You have a new message."
              : `${chat.author_name ?? "Someone"} ${event === "mention" ? "mentioned you." : "sent a message."}`,
            route: new URL(
              chat.parent_task_id ? `/chats/${chat.parent_task_id}?thread=${input.chatId}` : `/chats/${input.chatId}`,
              deps.publicAppUrl,
            ).toString(),
          }),
        };
        await coalesce(
          userId,
          input.chatId,
          () => deliver(deliveryDeps, push),
          async (since) => {
            try {
              if (!(await chatPushRecipients(deps.pool, input.chatId, input.authorUserId)).includes(userId)) return;
              const level = (
                await deps.pool.query<{ level: ChatPushLevel }>(
                  `SELECT ${chatPushLevelSql("t", "$2")} AS level FROM tasks t WHERE t.id=$1`,
                  [input.chatId, userId],
                )
              ).rows[0]?.level;
              if (!level || level === "off") return;
              const latest = (
                await deps.pool.query<{ count: string; author_count: string; author_name: string }>(
                  `SELECT count(*)::text count,count(DISTINCT m.author_user_id)::text author_count, (array_agg(COALESCE(u.name,'Someone') ORDER BY m.created_at DESC,m.id DESC))[1] author_name FROM chat_messages m LEFT JOIN users u ON u.id=m.author_user_id WHERE m.task_id=$1 AND m.kind='message' AND m.deleted_at IS NULL AND m.author_user_id<>$2 AND m.created_at>$3 AND m.created_at<=$4 AND ($5::text<>'mentions' OR m.mentioned_user_ids @> ARRAY[$2]::uuid[])`,
                  [input.chatId, userId, since, now(), level],
                )
              ).rows[0];
              if (!latest || Number(latest.count) === 0) return;
              await deliver(deliveryDeps, {
                ...push,
                event: level === "mentions" ? "mention" : push.event,
                transitionKey: `chat-summary:${input.messageId}`,
                content: (hide) => ({
                  ...push.content(hide),
                  body: hide
                    ? "You have new messages."
                    : `${latest.author_name}${Number(latest.author_count) > 1 ? ` and ${Number(latest.author_count) - 1} ${Number(latest.author_count) === 2 ? "other" : "others"}` : ""} · ${latest.count} new ${level === "mentions" ? (Number(latest.count) === 1 ? "mention" : "mentions") : Number(latest.count) === 1 ? "message" : "messages"}`,
                }),
              });
            } catch {
              (deps.logger ?? log).warn("chat summary notification failed", { chat_id: input.chatId });
            }
          },
          windows.get(userId) ?? null,
        );
      };
      for (let offset = 0; offset < recipients.length; offset += 8)
        await Promise.all(recipients.slice(offset, offset + 8).map(deliverRecipient));
    } catch {
      (deps.logger ?? log).warn("chat message notification failed", {
        chat_id: input.chatId,
        message_id: input.messageId,
      });
    }
  };
  return { notifyChatMessage };
}
