import type Redis from "ioredis";
import type { PushTerminalOutcome } from "@/agent/session-finalize.ts";
import { isChatV1Enabled } from "@/chat/chat-v1-flag.ts";
import type { PgPool } from "@/db/pool.ts";
import { loadAccessibleTaskFollowerIds } from "@/notifications/task-followers.ts";
import { createLogger, type Logger } from "@/shared/logger.ts";
import type { NativePushTokenStore } from "./native-push-token-store.ts";
import type { OneSignalSender } from "./onesignal-sender.ts";
import { PUSH_READ_RECEIPT_RECHECK_DELAY_MS } from "./push-timing.ts";
import {
  deliverTaskPushToRecipient,
  recipientHasReadSince,
  type TaskPushRecipientDependencies,
} from "./task-push-recipient.ts";
import { renderNativeTaskSettlementPayload } from "./task-settlement-payload.ts";
import { loadThreadPushRecipients } from "./thread-push-recipients.ts";
import type { WebPushConfig } from "./web-push-config.ts";
import type { WebPushDeliveryStore } from "./web-push-delivery-store.ts";
import type { WebPushSender } from "./web-push-sender.ts";

export { hasExactWebPushFlag, PUSH_READ_RECEIPT_FRESHNESS_MS } from "./task-push-recipient.ts";

const log = createLogger("task-settlement-notifier");

export interface NotifyTaskSettledInput {
  taskId: string;
  sessionId: string;
  outcome: PushTerminalOutcome;
  transitionKey: string;
  settlementActivityAt: Date;
}

interface TaskPushAuthorityRow {
  kind?: string;
  created_by: string | null;
  team_id: string | null;
  project_id: string | null;
  title: string;
  feature_flags: unknown;
}

export interface TaskSettlementNotifierDependencies {
  pool: PgPool;
  redis?: Pick<Redis, "exists" | "set">;
  config: WebPushConfig;
  publicAppUrl: string;
  sender: WebPushSender;
  deliveryStore: Pick<WebPushDeliveryStore, "recordDecision" | "admitSettlement" | "settleSettlement">;
  nativeSender?: OneSignalSender;
  nativeTokenStore?: NativePushTokenStore;
  now?: () => Date;
  schedule?: (callback: () => void | Promise<void>, delayMs: number) => unknown;
  logger?: Pick<Logger, "warn">;
}

export function createTaskSettlementNotifier(deps: TaskSettlementNotifierDependencies): {
  notifyTaskSettled(input: NotifyTaskSettledInput): void;
} {
  const now = deps.now ?? (() => new Date());
  const schedule = deps.schedule ?? ((callback, delayMs) => setTimeout(() => void callback(), delayMs));
  const notifierLog = deps.logger ?? log;
  const recipientDeps: TaskPushRecipientDependencies = { ...deps, now, logger: notifierLog };

  async function recordSuppression(input: NotifyTaskSettledInput, userId: string): Promise<void> {
    await deps.deliveryStore.recordDecision({
      userId,
      taskId: input.taskId,
      event: input.outcome,
      transitionKey: input.transitionKey,
      outcome: "suppressed_read",
      now: now(),
    });
  }

  async function fire(input: NotifyTaskSettledInput): Promise<void> {
    const scheduled = await deps.pool.query<{ scheduled: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM scheduled_run_executions WHERE agent_session_id = $1
       ) AS scheduled`,
      [input.sessionId],
    );
    if (scheduled.rows[0]?.scheduled === true) return;

    const authority = await deps.pool.query<TaskPushAuthorityRow>(
      `SELECT t.kind, t.created_by, t.team_id, t.project_id, t.title, team.feature_flags
         FROM tasks t
         LEFT JOIN teams team ON team.id = t.team_id
        WHERE t.id = $1`,
      [input.taskId],
    );
    const task = authority.rows[0];
    if (!task) return;
    const taskAuthority = task;
    if (task.kind === "thread" && !isChatV1Enabled(task.feature_flags)) return;
    const threadRecipients = task.kind === "thread" ? await loadThreadPushRecipients(deps.pool, input.taskId) : null;
    const followerIds = threadRecipients
      ? threadRecipients.map((row) => row.userId)
      : await loadAccessibleTaskFollowerIds(deps.pool, input.taskId, {
          id: input.taskId,
          createdBy: taskAuthority.created_by,
          teamId: taskAuthority.team_id,
          projectId: taskAuthority.project_id,
        });
    if (followerIds.length === 0) return;

    async function notifyRecipient(userId: string): Promise<void> {
      if (await recipientHasReadSince(recipientDeps, userId, input.taskId, input.settlementActivityAt)) {
        await recordSuppression(input, userId);
        return;
      }

      await deliverTaskPushToRecipient(recipientDeps, {
        userId,
        taskId: input.taskId,
        event: input.outcome,
        transitionKey: input.transitionKey,
        teamId: taskAuthority.team_id,
        featureFlags: taskAuthority.feature_flags,
        content: (hidePreview) => {
          const content = renderNativeTaskSettlementPayload({
            taskId: input.taskId,
            taskTitle: taskAuthority.title,
            outcome: input.outcome,
            hidePreview,
            publicAppUrl: deps.publicAppUrl,
          });
          const thread = threadRecipients?.find((row) => row.userId === userId);
          return thread ? { ...content, route: new URL(thread.url, deps.publicAppUrl).toString() } : content;
        },
      });
    }

    for (const userId of followerIds) {
      try {
        await notifyRecipient(userId);
      } catch {
        notifierLog.warn("push settlement recipient failed", {
          event: "push_settlement_recipient_failed",
          recipient_id: userId,
        });
      }
    }
  }

  function notifyTaskSettled(input: NotifyTaskSettledInput): void {
    schedule(async () => {
      await fire(input).catch(() => {
        notifierLog.warn("web push settlement policy failed", { event: "web_push_settlement_policy_failed" });
      });
    }, PUSH_READ_RECEIPT_RECHECK_DELAY_MS);
  }

  return { notifyTaskSettled };
}
