import { type InboxReadAtMap, isTaskUnread } from "../stores/inbox-read-store";
import { NATIVE_SHELL_PLUGIN, nativePlugin } from "./runtime-platform";

/** Wire-visible AwesomicShell method from mobile/BRIDGE-CONTRACT.md. */
export const NATIVE_BADGE_METHOD = "setBadgeCount";

export interface BadgeChatLike {
  id: string;
  createdAt: string;
  lastActivityAt?: string | null | undefined;
  contentAt?: string | null | undefined;
  notificationFollowing?: boolean | undefined;
}

/**
 * Chats that put a number on the app icon: unread by the same rule as the
 * Recents dot, and still followed for notifications. A chat the user stopped
 * following never pushes, so it must not keep the icon lit either. The open
 * chat is being read, so it never counts.
 */
export function countUnreadChats(
  chats: readonly BadgeChatLike[],
  readAt: InboxReadAtMap,
  options: { activeTaskId?: string | null; hiddenIds?: ReadonlySet<string> } = {},
): number {
  const seen = new Set<string>();
  let count = 0;
  for (const chat of chats) {
    if (seen.has(chat.id)) continue;
    seen.add(chat.id);
    if (chat.id === options.activeTaskId || options.hiddenIds?.has(chat.id)) continue;
    // `undefined` only on a stale cached row: fail open, like the dot does.
    if (chat.notificationFollowing === false) continue;
    if (
      isTaskUnread(
        {
          id: chat.id,
          createdAt: chat.createdAt,
          lastActivityAt: chat.lastActivityAt ?? null,
          contentAt: chat.contentAt ?? null,
        },
        readAt,
      )
    )
      count += 1;
  }
  return count;
}

/** Chats the list is already dropping (pending removal or a local delete): they never count. */
export function badgeHiddenChatIds(
  pendingRemovalIds: Readonly<Record<string, boolean | undefined>> | null | undefined,
  taskListMutations: Readonly<Record<string, { kind: string }>> | null | undefined,
): Set<string> {
  const hidden = new Set<string>();
  for (const [id, pending] of Object.entries(pendingRemovalIds ?? {})) if (pending) hidden.add(id);
  for (const [id, mutation] of Object.entries(taskListMutations ?? {})) if (mutation.kind === "delete") hidden.add(id);
  return hidden;
}

type BadgeNavigator = {
  setAppBadge?: (count?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

/**
 * Put `count` on the app icon; 0 clears it. The iOS shell takes it through
 * AwesomicShell; the desktop app and installed PWAs use the Badging API.
 * Every surface without either is a silent no-op.
 */
export async function applyAppBadge(
  count: number,
  nav: BadgeNavigator | undefined = globalThis.navigator as BadgeNavigator | undefined,
): Promise<void> {
  const safe = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  const plugin = nativePlugin(NATIVE_SHELL_PLUGIN, [NATIVE_BADGE_METHOD]);
  try {
    if (plugin) {
      await (plugin[NATIVE_BADGE_METHOD] as (options: { count: number }) => Promise<unknown>)({ count: safe });
      return;
    }
    if (safe === 0 && typeof nav?.clearAppBadge === "function") await nav.clearAppBadge();
    else if (typeof nav?.setAppBadge === "function") await nav.setAppBadge(safe);
  } catch {
    // Badging is decoration: a refused permission must never break the app.
  }
}
