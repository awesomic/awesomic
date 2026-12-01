import { type AssignedTaskSource, assignedTaskRowLead } from "../../lib/assigned-task";
import { useAuthStore } from "../../stores/auth-store";
import { isTaskUnread, useInboxReadStore } from "../../stores/inbox-read-store";
import type { TabDescriptor } from "../../stores/tabs-store";
import { type Task, useTaskStore } from "../../stores/task-store";
import type { ChatLeadPerson } from "../project/chat-status-marker";
import { isChatRunning } from "../project/sidebar-navigation-helpers";
import { tabTaskId } from "./tab-meta";

export interface TabChatState {
  task: Task | null;
  running: boolean;
  unread: boolean;
  /** The face the chat's Recents row leads with instead of the agent's logo; null when the agent leads. */
  person: ChatLeadPerson | null;
}

const NO_CHAT: TabChatState = { task: null, running: false, unread: false, person: null };

type TabChatTask = AssignedTaskSource &
  Pick<Task, "id" | "createdAt" | "lastActivityAt" | "contentAt" | "sessionStatus" | "status">;

/**
 * What a tab shows about its chat, derived exactly as the chat's Recents row
 * derives it: the same lead face (`assignedTaskRowLead`), the same running rule
 * and the same read receipt. Whether the tab is on screen is the chip's call.
 */
export function tabChatMarks(
  task: TabChatTask,
  readAt: string | undefined,
  viewerId: string | null,
): Omit<TabChatState, "task"> {
  return {
    running: isChatRunning({ sessionStatus: task.sessionStatus ?? null, status: task.status }),
    unread: isTaskUnread(
      {
        id: task.id,
        createdAt: task.createdAt,
        lastActivityAt: task.lastActivityAt ?? null,
        contentAt: task.contentAt ?? null,
      },
      readAt === undefined ? {} : { [task.id]: readAt },
    ),
    person: assignedTaskRowLead(task, viewerId),
  };
}

/**
 * What a tab knows about its chat. Each tab subscribes to its own task row and
 * read receipt only, so a busy chat list re-renders the tab whose chat changed,
 * not the whole strip.
 */
export function useTabChat(tab: TabDescriptor): TabChatState {
  const taskId = tabTaskId(tab.path);
  const task = useTaskStore((state) => (taskId ? (state.tasks.find((item) => item.id === taskId) ?? null) : null));
  const readAt = useInboxReadStore((state) => (taskId ? state.readAt[taskId] : undefined));
  const viewerId = useAuthStore((state) => state.user?.id ?? null);
  if (!task) return NO_CHAT;
  return { task, ...tabChatMarks(task, readAt, viewerId) };
}
