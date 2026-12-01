import type { AgentProvider, AgentSessionStatus } from "../api/agent-session";
import { isChatRunning } from "../components/project/sidebar-navigation-helpers";
import { type InboxReadAtMap, isTaskUnread, newestActivityIso } from "../stores/inbox-read-store";

export interface RecentsChatLike {
  id: string;
  createdAt: string;
  lastActivityAt?: string | null | undefined;
  contentAt?: string | null | undefined;
  provider?: AgentProvider | null | undefined;
  sessionStatus?: AgentSessionStatus | null | undefined;
  status: string;
}

/** What a Recents row shows about its chat besides the title: agent, working, unread. */
export interface RecentsChatState {
  provider: AgentProvider | null;
  running: boolean;
  unread: boolean;
}

function isUnread(task: RecentsChatLike, readAt: InboxReadAtMap): boolean {
  return isTaskUnread(
    {
      id: task.id,
      createdAt: task.createdAt,
      lastActivityAt: task.lastActivityAt ?? null,
      contentAt: task.contentAt ?? null,
    },
    readAt,
  );
}

export function recentsChatState(task: RecentsChatLike, readAt: InboxReadAtMap): RecentsChatState {
  return {
    provider: task.provider ?? null,
    running: isChatRunning({ sessionStatus: task.sessionStatus ?? null, status: task.status }),
    unread: isUnread(task, readAt),
  };
}

/**
 * Receipts for "Mark all as read": only the chats that are unread now, each
 * acknowledged at its own newest activity (the server clamps anything later).
 * Covers the rows passed in — Recents loads its history page by page, so older
 * pages the user has not scrolled to are not touched.
 */
export function unreadChatReceipts(
  tasks: readonly RecentsChatLike[],
  readAt: InboxReadAtMap,
): Array<{ id: string; activityAt: string }> {
  const receipts: Array<{ id: string; activityAt: string }> = [];
  for (const task of tasks) {
    if (!isUnread(task, readAt)) continue;
    // No parseable time means no receipt the server would accept; leave it be.
    const activityAt = newestActivityIso(task.contentAt, task.lastActivityAt, task.createdAt);
    if (activityAt) receipts.push({ id: task.id, activityAt });
  }
  return receipts;
}

/**
 * The "Unread only" view: the rows passed in that are unread now, in order.
 * Off returns the same array, so memoized consumers keep their reference.
 */
export function filterUnreadChats<T extends RecentsChatLike>(
  tasks: readonly T[],
  readAt: InboxReadAtMap,
  unreadOnly: boolean,
): readonly T[] {
  if (!unreadOnly) return tasks;
  return tasks.filter((task) => isUnread(task, readAt));
}
