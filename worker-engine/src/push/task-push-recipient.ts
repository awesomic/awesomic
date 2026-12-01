import type Redis from "ioredis";
import { isChatV1Enabled } from "@/chat/chat-v1-flag.ts";
import { chatVisibleToUserSql } from "@/projects/chat-access.ts";
import { isChatFocused } from "./chat-presence.ts";
import { type ChatPushLevel, chatPushAllowed, chatPushLevelSql } from "./chat-push-level.ts";
import { threadTurnAuthorSql } from "./thread-push-recipients.ts";
/**
 * One task push to one person, over whichever channel they have: native tokens first (the
 * apps), Web Push subscriptions otherwise when the team has the `web_push` flag. Shared by the
 * agent's settlement pushes (`task-settlement-notifier.ts`) and the people pushes on an assigned
 * task (`task-assignment-notifier.ts`), so both keep one ledger row per (person, task,
 * transition), one hourly cap and one set of channel rules.
 *
 * The caller decides whether the person should hear about it at all (access, read receipts);
 * this module only records "no channel" (`suppressed_prefs`), admits the push against the cap,
 * sends, and settles the admission.
 */

import type { PgPool } from "@/db/pool.ts";
import type { Logger } from "@/shared/logger.ts";
import type { NativePushTokenStore } from "./native-push-token-store.ts";
import { deriveOneSignalIdempotencyKey, type OneSignalSender } from "./onesignal-sender.ts";
import { renderTaskPushPayload, type TaskPushContent } from "./task-settlement-payload.ts";
import type { WebPushConfig } from "./web-push-config.ts";
import type { PushDeliveryEvent, PushSubscriptionSnapshot, WebPushDeliveryStore } from "./web-push-delivery-store.ts";
import type { WebPushSender } from "./web-push-sender.ts";

export interface TaskPushRecipientDependencies {
  redis?: Pick<Redis, "exists">;
  pool: Pick<PgPool, "query">;
  config: WebPushConfig;
  publicAppUrl: string;
  sender: WebPushSender;
  deliveryStore: Pick<WebPushDeliveryStore, "recordDecision" | "admitSettlement" | "settleSettlement">;
  nativeSender?: OneSignalSender;
  nativeTokenStore?: NativePushTokenStore;
  now: () => Date;
  logger: Pick<Logger, "warn">;
}

export interface TaskPushToRecipient {
  userId: string;
  taskId: string;
  event: PushDeliveryEvent;
  transitionKey: string;
  /** The task's team and its feature flags: Web Push is a per-team opt-in (`web_push`). */
  teamId: string | null;
  featureFlags: unknown;
  /** The visible copy; `hidePreview` asks for the private form a locked screen may show. */
  content: (hidePreview: boolean) => TaskPushContent;
}

/** How recently a person must have had the chat open for a push about it to be redundant. */
export const PUSH_READ_RECEIPT_FRESHNESS_MS = 45_000;

interface PushSubscriptionRow {
  id: string;
  user_id: string;
  session_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  hide_preview: boolean;
}

export function hasExactWebPushFlag(value: unknown): boolean {
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      return false;
    }
  }
  return Boolean(
    parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed as { web_push?: unknown }).web_push === true,
  );
}

function subscriptionSnapshot(row: PushSubscriptionRow): PushSubscriptionSnapshot {
  return {
    id: row.id,
    userId: row.user_id,
    sessionId: row.session_id,
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    auth: row.auth,
    hidePreview: row.hide_preview,
  };
}

function parseTimestampMs(value: unknown): number | null {
  if (!(value instanceof Date) && typeof value !== "string") return null;
  const timestampMs = new Date(value).getTime();
  return Number.isFinite(timestampMs) ? timestampMs : null;
}

/**
 * Whether the person has the chat open right now and has already read up to `activityAt`: their
 * receipt was touched within {@link PUSH_READ_RECEIPT_FRESHNESS_MS} and covers that instant. A
 * failed read answers false: it must not silently turn an eligible push into a drop (the hourly
 * cap stays the backstop).
 */
export async function recipientHasReadSince(
  deps: Pick<TaskPushRecipientDependencies, "pool" | "now">,
  userId: string,
  taskId: string,
  activityAt: Date,
): Promise<boolean> {
  let viewedAtMs: number | null = null;
  let lastReadActivityAtMs: number | null = null;
  try {
    const receipt = await deps.pool.query<{ viewed_at: unknown; last_read_activity_at: unknown }>(
      `SELECT viewed_at, last_read_activity_at
         FROM chat_read_receipts
        WHERE user_id = $1 AND task_id = $2`,
      [userId, taskId],
    );
    const row = receipt.rows[0];
    if (row) {
      viewedAtMs = parseTimestampMs(row.viewed_at);
      lastReadActivityAtMs = parseTimestampMs(row.last_read_activity_at);
    }
  } catch {
    return false;
  }
  const activityAtMs = activityAt.getTime();
  return (
    viewedAtMs !== null &&
    lastReadActivityAtMs !== null &&
    Number.isFinite(activityAtMs) &&
    viewedAtMs > deps.now().getTime() - PUSH_READ_RECEIPT_FRESHNESS_MS &&
    lastReadActivityAtMs >= activityAtMs
  );
}

/** Delivers one push to one person; throws only on ledger/database failures, never on a send. */
export async function deliverTaskPushToRecipient(
  deps: TaskPushRecipientDependencies,
  push: TaskPushToRecipient,
): Promise<void> {
  if (isChatV1Enabled(push.featureFlags) && push.event !== "assigned") {
    const policy = (
      await deps.pool.query<{
        kind: string;
        level: ChatPushLevel;
        turn_author: boolean;
        focused_chat_id: string;
        visible: boolean;
      }>(
        `SELECT t.kind, ${chatPushLevelSql("t", "$2")} AS level, (${threadTurnAuthorSql("t")}=$2) AS turn_author, COALESCE(t.parent_task_id,t.id) focused_chat_id, ${chatVisibleToUserSql("t", "$2")} AS visible FROM tasks t WHERE t.id=$1`,
        [push.taskId, push.userId],
      )
    ).rows[0];
    // Legacy task-note recipients were authorized by task access (including Talent/own-scope).
    // People-chat membership and group defaults must not narrow that existing contract.
    if (
      !policy ||
      (!(policy.kind === "agent" && push.event === "message") &&
        ((policy.kind !== "agent" && !policy.visible) ||
          !chatPushAllowed({
            kind: policy.kind,
            level: policy.level,
            event: push.event,
            isTurnAuthor: policy.turn_author,
          }) ||
          (await isChatFocused(deps.redis, push.userId, policy.focused_chat_id))))
    ) {
      await deps.deliveryStore.recordDecision({
        userId: push.userId,
        taskId: push.taskId,
        event: push.event,
        transitionKey: push.transitionKey,
        outcome: "suppressed_prefs",
        now: deps.now(),
      });
      return;
    }
  }
  const { userId } = push;
  const nativeTokens = deps.nativeTokenStore ? await deps.nativeTokenStore.listForUser(userId) : [];
  const subscriptions =
    nativeTokens.length === 0 && push.teamId !== null && deps.config.enabled && hasExactWebPushFlag(push.featureFlags)
      ? (
          await deps.pool.query<PushSubscriptionRow>(
            `SELECT id, user_id, session_id, endpoint, p256dh, auth, hide_preview FROM push_subscriptions WHERE user_id = $1 ORDER BY id`,
            [userId],
          )
        ).rows
      : [];
  if (nativeTokens.length === 0 && subscriptions.length === 0) {
    await deps.deliveryStore.recordDecision({
      userId,
      taskId: push.taskId,
      event: push.event,
      transitionKey: push.transitionKey,
      outcome: "suppressed_prefs",
      now: deps.now(),
    });
    return;
  }
  const admission = await deps.deliveryStore.admitSettlement({
    userId,
    taskId: push.taskId,
    event: push.event,
    transitionKey: push.transitionKey,
    maxPerUserPerHour: deps.config.maxPerUserPerHour,
    now: deps.now(),
  });
  if (admission.kind !== "admitted") return;
  let sent = false;
  if (nativeTokens.length > 0) {
    const tokensByPrivacy = new Map<boolean, typeof nativeTokens>();
    for (const nativeToken of nativeTokens) {
      const batch = tokensByPrivacy.get(nativeToken.hidePreview);
      if (batch) batch.push(nativeToken);
      else tokensByPrivacy.set(nativeToken.hidePreview, [nativeToken]);
    }
    for (const [hidePreview, batch] of tokensByPrivacy) {
      try {
        const result = deps.nativeSender
          ? await deps.nativeSender.send({
              subscriptionIds: batch.map((token) => token.token),
              notification: push.content(hidePreview),
              idempotencyKey: deriveOneSignalIdempotencyKey({
                userId,
                transitionKey: push.transitionKey,
                hidePreview,
              }),
            })
          : { outcome: "unconfigured" as const, errorCategory: null, invalidSubscriptionIds: [] };
        if (result.outcome === "sent") sent = true;
        for (const invalidSubscriptionId of result.invalidSubscriptionIds) {
          try {
            await deps.nativeTokenStore?.removeExact(userId, invalidSubscriptionId);
          } catch {
            deps.logger.warn("native push invalid subscription cleanup failed", {
              event: "native_push_invalid_subscription_cleanup_failed",
            });
          }
        }
        if (result.outcome !== "sent")
          deps.logger.warn("native push delivery failed", {
            event: "native_push_delivery_failed",
            outcome: result.outcome,
            error_category: result.errorCategory,
          });
      } catch {
        deps.logger.warn("native push delivery failed", {
          event: "native_push_delivery_failed",
          outcome: "failed",
          error_category: "unknown",
        });
      }
    }
  } else {
    for (const row of subscriptions) {
      const subscription = subscriptionSnapshot(row);
      await deps.sender
        .send({
          taskId: push.taskId,
          event: push.event,
          transitionKey: push.transitionKey,
          subscription,
          payload: renderTaskPushPayload(push.content(subscription.hidePreview)),
        })
        .then((result) => {
          if (result.outcome === "sent") sent = true;
        })
        .catch(() => {
          deps.logger.warn("web push delivery failed", { event: "web_push_delivery_failed" });
        });
    }
  }
  await deps.deliveryStore.settleSettlement({
    userId,
    taskId: push.taskId,
    event: push.event,
    transitionKey: push.transitionKey,
    outcome: sent ? "sent" : "failed",
    now: deps.now(),
  });
}
