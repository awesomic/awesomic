import { legacyTaskKindSql } from "@/projects/chat-access.ts";
/**
 * Pushes between the people on an assigned task (`POST /teammate-tasks`, `POST /tasks/:id/notes`):
 *
 * - `notifyTaskAssigned` tells the assignee someone gave them a task, right after the commit.
 * - `notifyTaskNote` tells everyone else on the task that a person wrote in its chat. The people
 *   are the task's followers with access: the creator follows from their own first message, the
 *   assignee from the moment the task is assigned, and anyone who writes there joins them. An
 *   explicit unfollow is respected. The author is never notified of their own message.
 *
 * Both reuse the settlement pushes' channels, ledger, hourly cap and team `web_push` rule
 * (`task-push-recipient.ts`), each with its own idempotency key. Everything runs scheduled and
 * after the request committed; a failure is logged and never reaches the request.
 */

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
import {
  privateTaskPushContent,
  type TaskPushContent,
  taskPushRoute,
  truncatePushLine,
} from "./task-settlement-payload.ts";
import type { WebPushConfig } from "./web-push-config.ts";
import type { PushDeliveryEvent, WebPushDeliveryStore } from "./web-push-delivery-store.ts";
import type { WebPushSender } from "./web-push-sender.ts";

const log = createLogger("task-assignment-notifier");

/** Ledger events (migration 374). */
export const TASK_ASSIGNED_PUSH_EVENT = "assigned" satisfies PushDeliveryEvent;
export const TASK_NOTE_PUSH_EVENT = "message" satisfies PushDeliveryEvent;

/** One push per assignment and one per message, however often the request is retried. */
export function taskAssignedTransitionKey(taskId: string, assignmentVersion?: number): string {
  // A work item's version marks one assignment, so handing a task A -> B -> A tells A twice, not never.
  return assignmentVersion === undefined ? `assigned:${taskId}` : `assigned:${taskId}:${assignmentVersion}`;
}
export function taskNoteTransitionKey(messageId: string): string {
  return `note:${messageId}`;
}

/** Copy used when a person has no display name. */
const SOMEONE = "A teammate";

export function taskAssignedPushContent(input: {
  taskId: string;
  creatorName: string | null;
  taskTitle: string;
  publicAppUrl: string;
}): TaskPushContent {
  return {
    title: truncatePushLine(`${input.creatorName?.trim() || SOMEONE} assigned you a task`),
    body: truncatePushLine(input.taskTitle),
    route: taskPushRoute(input.taskId, input.publicAppUrl),
  };
}

export function taskNotePushContent(input: {
  taskId: string;
  authorName: string | null;
  taskTitle: string | null;
  text: string;
  publicAppUrl: string;
}): TaskPushContent {
  const author = input.authorName?.trim() || SOMEONE;
  const title = input.taskTitle?.trim();
  return {
    title: truncatePushLine(title ? `${author} in ${title}` : author),
    body: truncatePushLine(input.text),
    route: taskPushRoute(input.taskId, input.publicAppUrl),
  };
}

export interface NotifyTaskAssignedInput {
  taskId: string;
  assigneeId: string;
  creatorName: string | null;
  taskTitle: string;
  /** The work item's version after the assignment; absent for a teammate task, which is assigned once. */
  assignmentVersion?: number;
}

export interface NotifyTaskNoteInput {
  taskId: string;
  messageId: string;
  authorId: string;
  authorName: string | null;
  text: string;
  /** The message's own instant: a person already reading past it is not pushed. */
  createdAt: Date;
}

export interface TaskAssignmentNotifier {
  notifyTaskAssigned(input: NotifyTaskAssignedInput): void;
  notifyTaskNote(input: NotifyTaskNoteInput): void;
}

export interface TaskAssignmentNotifierDependencies {
  pool: PgPool;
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

interface TaskPushRow {
  created_by: string | null;
  team_id: string | null;
  project_id: string | null;
  title: string | null;
  assigned_to: string | null;
  /** Who the task's primary work item is assigned to (the chat header's "Assign to"), if a person. */
  work_item_assignee: string | null;
  feature_flags: unknown;
}

/** An assignment push goes out at once: nobody can have read a task they do not know about yet. */
const ASSIGNED_PUSH_DELAY_MS = 0;

export function createTaskAssignmentNotifier(deps: TaskAssignmentNotifierDependencies): TaskAssignmentNotifier {
  const now = deps.now ?? (() => new Date());
  const schedule = deps.schedule ?? ((callback, delayMs) => setTimeout(() => void callback(), delayMs));
  const notifierLog = deps.logger ?? log;
  const recipientDeps: TaskPushRecipientDependencies = { ...deps, now, logger: notifierLog };

  /**
   * `anyChatKind` also reads a tracked group chat or DM, whose primary chat carries the work item an
   * "Assign to" targets; the note push keeps to task chats.
   */
  async function loadTask(taskId: string, anyChatKind = false): Promise<TaskPushRow | undefined> {
    const result = await deps.pool.query<TaskPushRow>(
      `SELECT t.created_by, t.team_id, t.project_id, t.title, t.assigned_to, team.feature_flags,
              (SELECT w.assignee_user_id FROM work_item_chats l JOIN work_items w ON w.id = l.work_item_id
                WHERE l.chat_id = t.id AND l.role = 'primary' AND l.unlinked_at IS NULL AND w.archived_at IS NULL
                LIMIT 1) AS work_item_assignee
         FROM (SELECT * FROM tasks t${anyChatKind ? "" : ` WHERE ${legacyTaskKindSql("t")}`}) t
         LEFT JOIN teams team ON team.id = t.team_id
        WHERE t.id = $1`,
      [taskId],
    );
    return result.rows[0];
  }

  async function fireAssigned(input: NotifyTaskAssignedInput): Promise<void> {
    const task = await loadTask(input.taskId, true);
    // Reassigned or unassigned before the push left: it is no longer theirs to hear about.
    if (!task || (task.assigned_to !== input.assigneeId && task.work_item_assignee !== input.assigneeId)) return;
    await deliverTaskPushToRecipient(recipientDeps, {
      userId: input.assigneeId,
      taskId: input.taskId,
      event: TASK_ASSIGNED_PUSH_EVENT,
      transitionKey: taskAssignedTransitionKey(input.taskId, input.assignmentVersion),
      teamId: task.team_id,
      featureFlags: task.feature_flags,
      content: (hidePreview) =>
        hidePreview
          ? privateTaskPushContent(input.taskId, deps.publicAppUrl)
          : taskAssignedPushContent({ ...input, publicAppUrl: deps.publicAppUrl }),
    });
  }

  async function fireNote(input: NotifyTaskNoteInput): Promise<void> {
    const task = await loadTask(input.taskId);
    if (!task) return;
    const followerIds = await loadAccessibleTaskFollowerIds(deps.pool, input.taskId, {
      id: input.taskId,
      createdBy: task.created_by,
      teamId: task.team_id,
      projectId: task.project_id,
    });
    for (const userId of followerIds) {
      if (userId === input.authorId) continue;
      try {
        if (await recipientHasReadSince(recipientDeps, userId, input.taskId, input.createdAt)) {
          await deps.deliveryStore.recordDecision({
            userId,
            taskId: input.taskId,
            event: TASK_NOTE_PUSH_EVENT,
            transitionKey: taskNoteTransitionKey(input.messageId),
            outcome: "suppressed_read",
            now: now(),
          });
          continue;
        }
        await deliverTaskPushToRecipient(recipientDeps, {
          userId,
          taskId: input.taskId,
          event: TASK_NOTE_PUSH_EVENT,
          transitionKey: taskNoteTransitionKey(input.messageId),
          teamId: task.team_id,
          featureFlags: task.feature_flags,
          content: (hidePreview) =>
            hidePreview
              ? privateTaskPushContent(input.taskId, deps.publicAppUrl)
              : taskNotePushContent({ ...input, taskTitle: task.title, publicAppUrl: deps.publicAppUrl }),
        });
      } catch {
        notifierLog.warn("task note push recipient failed", {
          event: "task_note_push_recipient_failed",
          recipient_id: userId,
        });
      }
    }
  }

  return {
    notifyTaskAssigned(input) {
      schedule(async () => {
        await fireAssigned(input).catch(() => {
          notifierLog.warn("task assignment push failed", { event: "task_assignment_push_failed" });
        });
      }, ASSIGNED_PUSH_DELAY_MS);
    },
    notifyTaskNote(input) {
      // The same window settlement pushes wait, so a person reading along is not pushed.
      schedule(async () => {
        await fireNote(input).catch(() => {
          notifierLog.warn("task note push failed", { event: "task_note_push_failed" });
        });
      }, PUSH_READ_RECEIPT_RECHECK_DELAY_MS);
    },
  };
}
