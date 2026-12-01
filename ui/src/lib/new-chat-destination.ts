import { useEffect, useRef } from "react";
import type { NavigateOptions } from "react-router-dom";
import { fetchTaskPage } from "../api/tasks";
import { useAuthStore } from "../stores/auth-store";
import { registerAuthenticatedStateReset } from "../stores/authenticated-state-registry";
import { useTaskStore } from "../stores/task-store";
import { EXPLORE_PATH, NEW_TASK_PATH, newTaskNavigation } from "./new-task-path";

// What the last own-chat read said, so a "New chat" press can answer at once. Forgotten on sign-out
// and on a principal change, like the task cache it stands in for.
let knownOwnChat: { userId: string; hasOwnChat: boolean } | null = null;
registerAuthenticatedStateReset("new-chat-own-chat-read", () => {
  knownOwnChat = null;
  lastReadApplied = lastReadStarted;
});

let lastReadStarted = 0;
let lastReadApplied = 0;

/** Numbers an own-chat read when it starts, so answers that come back out of order can be told apart. */
export function startOwnChatRead(): number {
  lastReadStarted += 1;
  return lastReadStarted;
}

/**
 * Recorded once an own-chat read answers. Reads answer out of order (the shell's first one, one after a
 * route change): only the read that started last wins, so an older "no chat" never overwrites a newer
 * "has a chat", and a fresh empty read still replaces "has a chat" after the last chat is deleted.
 */
export function rememberOwnChatRead(userId: string, hasOwnChat: boolean, readNumber: number): void {
  if (readNumber < lastReadApplied) return;
  lastReadApplied = readNumber;
  knownOwnChat = { userId, hasOwnChat };
}

/** The task cache is wiped on every principal change, so a row it holds by this author is proof enough. */
export function hasCachedOwnChat(tasks: readonly { createdBy?: string | null }[], userId: string): boolean {
  return tasks.some((task) => task.createdBy === userId);
}

/**
 * Where "New chat" opens: Recents once the account has a chat of its own, Explore (the composer
 * and the catalog) before its first. Answers at once from the cached chats, or from the last
 * own-chat read; while that read is still in flight it opens Recents, which shows an empty
 * account its own greeting and starters, so a returning account is never sent to the catalog.
 * Keep `useStudioLanding` mounted for the signed-in account so the answer is ready by the first press.
 */
export function newChatPath(): typeof NEW_TASK_PATH | typeof EXPLORE_PATH {
  const userId = useAuthStore.getState().user?.id ?? null;
  if (!userId) return NEW_TASK_PATH;
  if (hasCachedOwnChat(useTaskStore.getState().tasks, userId)) return NEW_TASK_PATH;
  return knownOwnChat?.userId === userId && !knownOwnChat.hasOwnChat ? EXPLORE_PATH : NEW_TASK_PATH;
}

/** The arguments of a "New chat" navigation: `navigate(...newChatNavigation(pathname, search))`. */
export function newChatNavigation(
  currentPathname: string,
  currentSearch = "",
): [typeof NEW_TASK_PATH | typeof EXPLORE_PATH, NavigateOptions] {
  const to = newChatPath();
  return [to, newTaskNavigation(currentPathname, currentSearch, to)];
}

/**
 * Re-reads an account whose chats are not in the task cache on each route change after the first: one whose
 * read failed or has not landed, one recorded as empty, and one that deleted its last chat. The first chat is created on some page,
 * usually Explore, and then opens its own route; a chat made by a path that never touches the task cache
 * (a Talent brief, a Remix) would otherwise leave "no chat yet" standing, and New chat would keep opening
 * Explore. Accounts whose chats are cached never read.
 */
export function useRecheckEmptyAccount(pathname: string): void {
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const seenPathname = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: one read per route change, not per render.
  useEffect(() => {
    const first = seenPathname.current === null;
    seenPathname.current = pathname;
    // The shell's own read covers the first route.
    if (first || !userId) return;
    if (hasCachedOwnChat(useTaskStore.getState().tasks, userId)) return;
    let active = true;
    const readNumber = startOwnChatRead();
    void fetchTaskPage({ scope: "mine", creator: userId, limit: 1 })
      .then((page) => {
        if (active) rememberOwnChatRead(userId, page.tasks.length > 0, readNumber);
      })
      .catch(() => {
        // A failed read leaves the answer as it was; the next route change reads again.
      });
    return () => {
      active = false;
    };
  }, [userId, pathname]);
}
