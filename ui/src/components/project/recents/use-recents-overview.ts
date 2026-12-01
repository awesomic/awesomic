import { useEffect, useState } from "react";
import { fetchTaskPage } from "@/api/tasks";
import { useOwnAgentActivity } from "@/hooks/use-own-agent-activity";
import { hasAgentActivity } from "@/lib/activity-calendar";
import { useTaskStore } from "@/stores/task-store";

/** The Activity card shows once a user has started this many chats of their own; before that it is mostly empty. */
export const RECENTS_ACTIVITY_MIN_OWN_CHATS = 20;

export interface RecentsOverview {
  /** The user's activity year; `null` while loading or after a failed read. */
  activity: ReturnType<typeof useOwnAgentActivity>["data"];
  /** Whether the user has any agent time. False for a brand-new user. */
  hasActivity: boolean;
  /** At least `RECENTS_ACTIVITY_MIN_OWN_CHATS` chats of their own. False while unknown or after a failed read. */
  enoughChats: boolean;
}

/** A page asked for `min` own chats proves the user has that many only when it comes back full. */
export function hasEnoughOwnChats(returned: number, min = RECENTS_ACTIVITY_MIN_OWN_CHATS): boolean {
  return returned >= min;
}

/** One `scope=mine` page of `min` rows answers "has this user started `min` chats?". */
function useEnoughOwnChats(userId: string | null): boolean {
  // The task cache is wiped on every principal change, so own rows it already holds are proof enough.
  const cachedEnough = useTaskStore((state) =>
    userId ? hasEnoughOwnChats(state.tasks.filter((task) => task.createdBy === userId).length) : false,
  );
  const [answer, setAnswer] = useState<{ userId: string; enough: boolean } | null>(null);
  useEffect(() => {
    if (!userId || cachedEnough) return;
    let active = true;
    // `scope=mine` also lists followed chats; `creator` narrows it to the ones this user started.
    void fetchTaskPage({ scope: "mine", creator: userId, limit: RECENTS_ACTIVITY_MIN_OWN_CHATS })
      .then((page) => {
        if (active) setAnswer({ userId, enough: hasEnoughOwnChats(page.tasks.length) });
      })
      // No count is no evidence of 20 chats: the card stays hidden, the list is unaffected.
      .catch(() => {
        if (active) setAnswer({ userId, enough: false });
      });
    return () => {
      active = false;
    };
  }, [userId, cachedEnough]);
  return cachedEnough || (answer?.userId === userId && answer.enough);
}

/**
 * Reads the user's activity for the Activity card. The list itself stays live
 * through `useRecentsTaskPages` (newest-page refresh and the desktop shell feed).
 */
export function useRecentsOverview(currentUserId: string | null): RecentsOverview {
  const { data: activity } = useOwnAgentActivity(currentUserId);
  const enoughChats = useEnoughOwnChats(currentUserId);
  return { activity, hasActivity: hasAgentActivity(activity?.activity), enoughChats };
}
