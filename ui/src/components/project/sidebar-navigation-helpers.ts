import type { AgentSessionStatus } from "../../api/agent-session";
import type { SidebarNavigationChat, SidebarNavigationProject } from "../../api/sidebar-navigation";
import type { BadgeChatLike } from "../../lib/app-badge";
import { type InboxReadAtMap, isTaskUnread } from "../../stores/inbox-read-store";

const SIDEBAR_NEWEST_CHAT_COUNT = 5;
const SIDEBAR_UNREAD_CHAT_COUNT = 5;
const SIDEBAR_VISIBLE_CHAT_LIMIT = 11;
const SIDEBAR_VISIBLE_EXPANDED_PROJECT_LIMIT = 5;
export const SIDEBAR_RECENT_CHAT_LIMIT = 12;

interface RecentRailTaskLike {
  id: string;
  createdAt: string;
  lastActivityAt?: string | null;
  createdBy?: string | null;
  assignedTo?: string | null | undefined;
  assignee?: { id: string } | null | undefined;
  notificationFollowing?: boolean;
}

// The rest of the personal rail is server-scoped to the signed-in user
// (sidebar-navigation `created_by = $1 OR assigned_to = $1`); Recents mirrors
// `GET /tasks?scope=mine` so it shows the user's own chats, the tasks assigned to
// them, and chats they follow (a teammate tagged them, or they followed it), not
// every teammate's. Fail closed: with no resolved user we show nothing rather
// than risk surfacing another user's tasks from the store.
export function selectRecentRailTasks<T extends RecentRailTaskLike>(
  tasks: readonly T[],
  archivedChatIds: ReadonlySet<string>,
  currentUserId: string | null,
  limit: number = SIDEBAR_RECENT_CHAT_LIMIT,
): T[] {
  if (currentUserId === null) return [];
  return [...tasks]
    .filter((task) => !archivedChatIds.has(task.id))
    .filter(
      (task) =>
        task.createdBy === currentUserId ||
        task.assignedTo === currentUserId ||
        task.assignee?.id === currentUserId ||
        task.notificationFollowing === true,
    )
    .sort((a, b) => activityTime(b.lastActivityAt ?? b.createdAt) - activityTime(a.lastActivityAt ?? a.createdAt))
    .slice(0, Math.max(0, limit));
}

/**
 * Unread chats among the Recents rail's rows (own, assigned + followed, newest
 * `SIDEBAR_RECENT_CHAT_LIMIT`), counted by the same rule as each row's unread dot so the
 * header number always matches the dots the rail shows. An own chat counts even with no follower row (older chats, seed data):
 * the rail shows it with a dot, so the counter must include it too.
 */
export function countRecentsUnread(
  tasks: readonly (RecentRailTaskLike & BadgeChatLike)[],
  hiddenIds: ReadonlySet<string>,
  currentUserId: string | null,
  readAt: InboxReadAtMap,
  activeTaskId: string | null,
): number {
  const scope = selectRecentRailTasks(tasks, hiddenIds, currentUserId);
  return scope.filter(
    (task) =>
      task.id !== activeTaskId &&
      isTaskUnread(
        {
          id: task.id,
          createdAt: task.createdAt,
          lastActivityAt: task.lastActivityAt ?? task.createdAt,
          contentAt: task.contentAt ?? null,
        },
        readAt,
      ),
  ).length;
}

const UNREAD_COUNT_DISPLAY_MAX = 99;

/** Counter text for an unread badge; null hides it. */
export function formatUnreadCount(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  return count > UNREAD_COUNT_DISPLAY_MAX ? `${UNREAD_COUNT_DISPLAY_MAX}+` : String(Math.floor(count));
}

function activityTime(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

/**
 * What the unread marker compares: the newest message, not the newest touch.
 * `activityAt` still orders the rail — a chat that was only touched keeps its
 * place in the list without claiming there is something to read.
 */
function chatReadState(chat: SidebarNavigationChat) {
  return {
    id: chat.id,
    createdAt: chat.activityAt,
    lastActivityAt: chat.activityAt,
    contentAt: chat.contentAt ?? null,
  };
}

function sortSidebarChatsNewestFirst(chats: readonly SidebarNavigationChat[]): SidebarNavigationChat[] {
  return [...chats].sort((a, b) => activityTime(b.activityAt) - activityTime(a.activityAt));
}

// Single source of truth for "the agent is actively working on this chat", shared
// by the row spinner marker and the float-to-top ordering so they never disagree.
export function isChatRunning(chat: { sessionStatus?: AgentSessionStatus | null; status: string }): boolean {
  return (
    ["queued", "running"].includes(chat.sessionStatus ?? "") ||
    ["accepted", "processing", "generating", "running"].includes(chat.status)
  );
}

// Float active (running) chats to the very top, then unread, then the rest — each
// tier ordered newest-first. Keeps live work and things needing attention visible
// no matter how old their last activity is.
export function sortSidebarChatsByPriority(
  chats: readonly SidebarNavigationChat[],
  readAt: InboxReadAtMap | null | undefined,
): SidebarNavigationChat[] {
  const safeReadAt = readAt && typeof readAt === "object" && !Array.isArray(readAt) ? readAt : {};
  const rank = (chat: SidebarNavigationChat): number => {
    if (isChatRunning(chat)) return 0;
    if (isTaskUnread(chatReadState(chat), safeReadAt)) return 1;
    return 2;
  };
  return [...chats].sort((a, b) => rank(a) - rank(b) || activityTime(b.activityAt) - activityTime(a.activityAt));
}

export function selectInitialSidebarChats(
  candidates: readonly SidebarNavigationChat[],
  readAt: InboxReadAtMap | null | undefined,
  activeTaskId: string | null,
): SidebarNavigationChat[] {
  const sorted = sortSidebarChatsNewestFirst(candidates);
  const selected = new Map<string, SidebarNavigationChat>();
  for (const chat of sorted.slice(0, SIDEBAR_NEWEST_CHAT_COUNT)) selected.set(chat.id, chat);

  const safeReadAt = readAt && typeof readAt === "object" && !Array.isArray(readAt) ? readAt : {};
  let unreadAdded = 0;
  for (const chat of sorted) {
    if (selected.has(chat.id)) continue;
    if (!isTaskUnread(chatReadState(chat), safeReadAt)) continue;
    selected.set(chat.id, chat);
    unreadAdded += 1;
    if (unreadAdded === SIDEBAR_UNREAD_CHAT_COUNT) break;
  }

  if (activeTaskId) {
    const active = sorted.find((chat) => chat.id === activeTaskId);
    if (active) selected.set(active.id, active);
  }

  return sortSidebarChatsByPriority([...selected.values()], safeReadAt).slice(0, SIDEBAR_VISIBLE_CHAT_LIMIT);
}

export function selectVisibleExpandedProjectIds(
  visibleProjects: readonly Pick<SidebarNavigationProject, "id">[],
  storedExpandedProjectIds: readonly string[],
  activeProjectId: string | null = null,
): string[] {
  const expanded = new Set(storedExpandedProjectIds);
  const visibleExpanded = visibleProjects.filter((project) => expanded.has(project.id)).map((project) => project.id);
  if (!activeProjectId || !expanded.has(activeProjectId) || !visibleExpanded.includes(activeProjectId)) {
    return visibleExpanded.slice(0, SIDEBAR_VISIBLE_EXPANDED_PROJECT_LIMIT);
  }
  return [activeProjectId, ...visibleExpanded.filter((id) => id !== activeProjectId)].slice(
    0,
    SIDEBAR_VISIBLE_EXPANDED_PROJECT_LIMIT,
  );
}
