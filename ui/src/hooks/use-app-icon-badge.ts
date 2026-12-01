import { useEffect, useMemo, useRef } from "react";
import { applyAppBadge, badgeHiddenChatIds, countUnreadChats } from "@/lib/app-badge";
import { useInboxReadStore } from "@/stores/inbox-read-store";
import { useTaskStore } from "@/stores/task-store";

/**
 * Mirrors the unread-chat count of the loaded chat list onto the app icon while
 * mounted; unmounting (sign-out) clears it.
 */
export function useAppIconBadge(activeTaskId: string | null): void {
  const tasks = useTaskStore((s) => s.tasks);
  const pendingRemovalIds = useTaskStore((s) => s.pendingRemovalIds);
  const taskListMutations = useTaskStore((s) => s.taskListMutations);
  const readAt = useInboxReadStore((s) => s.readAt);

  const count = useMemo(() => {
    const hidden = badgeHiddenChatIds(pendingRemovalIds, taskListMutations);
    return countUnreadChats(tasks ?? [], readAt, { activeTaskId, hiddenIds: hidden });
  }, [tasks, pendingRemovalIds, taskListMutations, readAt, activeTaskId]);
  const countRef = useRef(count);
  countRef.current = count;

  // Pushes add to the icon on the device (`ios_badgeType: "Increase"`), so the
  // exact count is re-applied on every list refresh, not only when it changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `tasks` and `readAt` are re-apply triggers.
  useEffect(() => {
    void applyAppBadge(count);
  }, [count, tasks, readAt]);

  useEffect(() => {
    // Coming back from the background: pushes may have raised the icon while
    // the list, and so the count, stayed the same.
    const reapply = () => {
      if (document.visibilityState === "visible") void applyAppBadge(countRef.current);
    };
    document.addEventListener("visibilitychange", reapply);
    window.addEventListener("focus", reapply);
    return () => {
      document.removeEventListener("visibilitychange", reapply);
      window.removeEventListener("focus", reapply);
      // Signing out leaves no one to count for: clear the icon.
      void applyAppBadge(0);
    };
  }, []);
}
