import type Redis from "ioredis";
import type { PgPool } from "@/db/pool.ts";
import { loadUsersWithTaskAccess, recordTaskParticipant } from "@/notifications/task-followers.ts";
import { parseChatPersonMentions } from "@/shared/chat-mentions.ts";
import { createLogger, type Logger } from "@/shared/logger.ts";
import { type ChatMessageNotify, createChatMessageNotifier } from "./chat-message-notifier.ts";
import type { NativePushTokenStore } from "./native-push-token-store.ts";
import type { OneSignalSender } from "./onesignal-sender.ts";
import { PUSH_READ_RECEIPT_RECHECK_DELAY_MS } from "./push-timing.ts";
import { renderTaskMentionNotification } from "./task-mention-payload.ts";
import {
  deliverTaskPushToRecipient,
  recipientHasReadSince,
  type TaskPushRecipientDependencies,
} from "./task-push-recipient.ts";
import type { WebPushConfig } from "./web-push-config.ts";
import { MENTION_PUSH_EVENT, type WebPushDeliveryStore } from "./web-push-delivery-store.ts";
import type { WebPushSender } from "./web-push-sender.ts";

const log = createLogger("task-mention-notifier");

/** Ledger transition key: one mention push per message and recipient (36-char UUID, well under 128 bytes). */
export function mentionTransitionKey(messageId: string): string {
  return `mention:${messageId}`;
}

export interface NotifyTaskMentionsInput {
  taskId: string;
  /** The accepted user message; its id keys the push ledger, so a replay never re-sends. */
  messageId: string;
  authorUserId: string;
  text: string;
  /**
   * People this same action already pushed (the assignee of a new teammate task gets
   * the "assigned" push). They still follow; they just don't get a second push.
   */
  alreadyNotifiedUserIds?: readonly string[];
}

/** Settles once every recipient is handled; it never rejects, so callers may drop the promise. */
export type TaskMentionNotify = (input: NotifyTaskMentionsInput) => Promise<void>;

interface MentionTaskRow {
  created_by: string | null;
  team_id: string | null;
  project_id: string | null;
  title: string | null;
  feature_flags: unknown;
  author_name: string | null;
  /** When the mentioning message was saved; a viewer whose receipt covers it is reading the chat. */
  message_created_at: Date | string | null;
}

export interface TaskMentionNotifierDependencies {
  pool: PgPool;
  redis?: Pick<Redis, "exists" | "set" | "pttl">;
  config: WebPushConfig;
  publicAppUrl: string;
  sender: WebPushSender;
  deliveryStore: Pick<WebPushDeliveryStore, "recordDecision" | "admitSettlement" | "settleSettlement">;
  nativeSender?: OneSignalSender;
  nativeTokenStore?: NativePushTokenStore;
  now?: () => Date;
  /** Waits out the read-receipt recheck window before pushing; injectable for tests. */
  wait?: (delayMs: number) => Promise<void>;
  schedule?: (callback: () => Promise<void>, delayMs: number) => unknown;
  logger?: Pick<Logger, "warn">;
}

/**
 * People tagged in a message follow the chat and get a "mentioned you" push.
 * Only tagged users who can already view the chat count; the author never
 * notifies themself. The follow happens at once and never overrides an
 * explicit Unfollow. The push waits out the read-receipt recheck window, then
 * skips (`suppressed_read`) anyone who is reading the chat and has seen the
 * message; an Unfollow does not stop this one push. Runs after the message is
 * accepted and never throws.
 */
export function createTaskMentionNotifier(deps: TaskMentionNotifierDependencies): {
  notifyTaskMentions: TaskMentionNotify;
  notifyChatMessage: ChatMessageNotify;
} {
  const notifierLog = deps.logger ?? log;
  const now = deps.now ?? (() => new Date());
  const wait = deps.wait ?? ((delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs)));
  const deliveryDeps: TaskPushRecipientDependencies = {
    pool: deps.pool,
    redis: deps.redis,
    config: deps.config,
    publicAppUrl: deps.publicAppUrl,
    sender: deps.sender,
    deliveryStore: deps.deliveryStore,
    nativeSender: deps.nativeSender,
    nativeTokenStore: deps.nativeTokenStore,
    now,
    logger: notifierLog,
  };

  async function handleTaskMentions(input: NotifyTaskMentionsInput): Promise<void> {
    const mentioned = parseChatPersonMentions(input.text)
      .map((mention) => mention.userId)
      .filter((userId) => userId !== input.authorUserId.toLowerCase());
    if (mentioned.length === 0) return;

    const taskResult = await deps.pool.query<MentionTaskRow>(
      `SELECT t.created_by, t.team_id, t.project_id, t.title, team.feature_flags, author.name AS author_name,
              (SELECT m.created_at FROM agent_messages m WHERE m.id = $3) AS message_created_at
         FROM tasks t
         LEFT JOIN teams team ON team.id = t.team_id
         LEFT JOIN users author ON author.id = $2
        WHERE t.id = $1`,
      [input.taskId, input.authorUserId, input.messageId],
    );
    const task = taskResult.rows[0];
    if (!task) return;
    const recipients = await loadUsersWithTaskAccess(
      deps.pool,
      { id: input.taskId, createdBy: task.created_by, teamId: task.team_id, projectId: task.project_id },
      mentioned,
    );

    const copy = {
      taskId: input.taskId,
      taskTitle: task.title,
      authorName: task.author_name,
      publicAppUrl: deps.publicAppUrl,
    };
    const followed: string[] = [];
    for (const userId of recipients) {
      try {
        await recordTaskParticipant(deps.pool, { userId, taskId: input.taskId });
        followed.push(userId);
      } catch {
        notifierLog.warn("mention recipient failed", { event: "push_mention_recipient_failed", recipient_id: userId });
      }
    }
    const alreadyNotified = new Set((input.alreadyNotifiedUserIds ?? []).map((id) => id.toLowerCase()));
    const pushTo = followed.filter((userId) => !alreadyNotified.has(userId.toLowerCase()));
    if (pushTo.length === 0) return;

    await wait(PUSH_READ_RECEIPT_RECHECK_DELAY_MS);
    const messageActivityAt = task.message_created_at === null ? null : new Date(task.message_created_at);
    const transitionKey = mentionTransitionKey(input.messageId);
    for (const userId of pushTo) {
      try {
        if (
          messageActivityAt !== null &&
          (await recipientHasReadSince(deliveryDeps, userId, input.taskId, messageActivityAt))
        ) {
          await deps.deliveryStore.recordDecision({
            userId,
            taskId: input.taskId,
            event: MENTION_PUSH_EVENT,
            transitionKey,
            outcome: "suppressed_read",
            now: now(),
          });
          continue;
        }
        await deliverTaskPushToRecipient(deliveryDeps, {
          userId,
          taskId: input.taskId,
          teamId: task.team_id,
          featureFlags: task.feature_flags,
          event: MENTION_PUSH_EVENT,
          transitionKey,
          content: (hidePreview) => renderTaskMentionNotification({ ...copy, hidePreview }),
        });
      } catch {
        notifierLog.warn("mention recipient failed", { event: "push_mention_recipient_failed", recipient_id: userId });
      }
    }
  }

  function notifyTaskMentions(input: NotifyTaskMentionsInput): Promise<void> {
    return handleTaskMentions(input).catch(() => {
      notifierLog.warn("mention notification failed", {
        event: "push_mention_policy_failed",
        task_id: input.taskId,
        message_id: input.messageId,
      });
    });
  }

  return { notifyTaskMentions, ...createChatMessageNotifier(deps) };
}
