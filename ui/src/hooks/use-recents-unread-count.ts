import { useMemo } from "react";
import { countRecentsUnread } from "@/components/project/sidebar-navigation-helpers";
import { badgeHiddenChatIds } from "@/lib/app-badge";
import { useAuthStore } from "@/stores/auth-store";
import { useInboxReadStore } from "@/stores/inbox-read-store";
import { useTaskStore } from "@/stores/task-store";

/**
 * How many chats in the viewer's Recents scope (their own and the ones they
 * follow, e.g. tagged in) are unread. Shared by the sidebar Recents header and
 * the phone bottom-nav Recents tab so both show the same number.
 */
export function useRecentsUnreadCount(activeTaskId: string | null): number {
  const tasks = useTaskStore((state) => state.tasks);
  const pendingRemovalIds = useTaskStore((state) => state.pendingRemovalIds);
  const taskListMutations = useTaskStore((state) => state.taskListMutations);
  const readAt = useInboxReadStore((state) => state.readAt);
  const currentUserId = useAuthStore((state) => state.user?.id ?? null);
  return useMemo(
    () =>
      countRecentsUnread(
        tasks ?? [],
        badgeHiddenChatIds(pendingRemovalIds, taskListMutations),
        currentUserId,
        readAt,
        activeTaskId,
      ),
    [activeTaskId, currentUserId, pendingRemovalIds, readAt, taskListMutations, tasks],
  );
}
