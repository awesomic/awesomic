import type { MouseEvent } from "react";
import type { TabTarget } from "../stores/tabs-store";
import { newChatPath } from "./new-chat-destination";
import { EXPLORE_PATH } from "./new-task-path";
import { requestNewTaskPromptFocus } from "./new-task-prompt-events";

/** The in-app tab for a chat: one shape for the sidebar, Home cards and the "+" menu. */
export function chatTabTarget(task: { id: string; title: string | null; brief?: string | null }): TabTarget {
  return {
    kind: "chat",
    path: `/tasks/${encodeURIComponent(task.id)}`,
    title: task.title?.trim() || task.brief?.trim() || "Chat",
  };
}

/**
 * The tab "New chat" opens: Recents (the prompt up top, the latest chats below) once the account has
 * a chat, Explore (the composer and the catalog) before its first.
 */
export function newChatTab(): TabTarget {
  const path = newChatPath();
  return { kind: "preview", path, title: path === EXPLORE_PATH ? "Explore" : "Recents" };
}

/**
 * Opens the New chat tab through `open` and gets its prompt focused: at once if that page (Recents, or
 * Explore before the first chat) is already mounted, or when its lazily loaded page mounts.
 */
export function openNewChatTab(open: (tab: TabTarget) => void): void {
  const tab = newChatTab();
  open(tab);
  requestNewTaskPromptFocus(Date.now(), typeof window === "undefined" ? null : window, tab.path);
}

const MIDDLE_BUTTON = 1;

/**
 * Middle-click handlers for something that opens in an in-app tab: the click opens
 * it, and pressing the wheel does not start the browser's autoscroll.
 */
export function middleClickProps(open: () => void): {
  onMouseDown: (event: MouseEvent) => void;
  onAuxClick: (event: MouseEvent) => void;
} {
  return {
    onMouseDown: (event) => {
      if (event.button === MIDDLE_BUTTON) event.preventDefault();
    },
    onAuxClick: (event) => {
      if (event.button !== MIDDLE_BUTTON) return;
      event.preventDefault();
      event.stopPropagation();
      open();
    },
  };
}
