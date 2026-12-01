import { useEffect, useState } from "react";
import { fetchTaskPage } from "../api/tasks";
import { getNavSection } from "../components/nav/sections";
import { useTaskStore } from "../stores/task-store";
import { hasCachedOwnChat, rememberOwnChatRead, startOwnChatRead } from "./new-chat-destination";
import { EXPLORE_PATH } from "./new-task-path";

type StudioLanding = string;

/**
 * Where "/" lands an account: Chats' Recents once it has started a chat of its own,
 * the composer before its first. Marketplace clients arrive through the
 * `/tasks` link, which keeps sending them to My Tasks (`HOME_PATH`).
 */
export function studioLandingPath({ hasOwnChat }: { hasOwnChat: boolean }): StudioLanding {
  return hasOwnChat ? getNavSection("messages").homePath : EXPLORE_PATH;
}

/**
 * Where "/" (`STUDIO_HOME_PATH` — the PWA `start_url` and the sign-in fallback)
 * sends `userId`, or null while that is still being read. Pass null to
 * skip the read entirely.
 *
 * A returning account usually has one of its chats in the persisted task cache
 * and resolves with no request. Otherwise one `scope=mine` row answers it.
 */
export function useStudioLanding(userId: string | null): StudioLanding | null {
  const cachedOwnChat = useTaskStore((state) => (userId ? hasCachedOwnChat(state.tasks, userId) : false));
  const [read, setRead] = useState<{ userId: string; landing: StudioLanding } | null>(null);

  useEffect(() => {
    if (!userId || cachedOwnChat) return;
    let active = true;
    // `scope=mine` also lists followed chats; `creator` narrows it to the ones this user started.
    const readNumber = startOwnChatRead();
    void fetchTaskPage({ scope: "mine", creator: userId, limit: 1 })
      .then((page) => {
        const hasOwnChat = page.tasks.length > 0;
        // A response for an account that is no longer on screen must not overwrite the current one's answer.
        if (!active) return;
        rememberOwnChatRead(userId, hasOwnChat, readNumber);
        setRead({ userId, landing: studioLandingPath({ hasOwnChat }) });
      })
      .catch((error: unknown) => {
        // A failed read is no evidence the account is new. Recents shows its own
        // load error with a retry, so the failure stays visible there.
        console.warn("[studio-home] Own-chat check failed; landing on Recents", error);
        // Not remembered for "New chat": the next read may answer properly.
        if (active) setRead({ userId, landing: studioLandingPath({ hasOwnChat: true }) });
      });
    return () => {
      active = false;
    };
  }, [userId, cachedOwnChat]);

  if (!userId) return null;
  if (cachedOwnChat) return studioLandingPath({ hasOwnChat: true });
  return read?.userId === userId ? read.landing : null;
}
