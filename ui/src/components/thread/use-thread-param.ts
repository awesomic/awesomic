import { useCallback } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useIsMobile } from "@/components/ui";
import { useTabsStore } from "../../stores/tabs-store";
export function threadPath(groupId: string, threadId: string): string {
  return `/chats/${encodeURIComponent(groupId)}?thread=${encodeURIComponent(threadId)}`;
}
export function existingThreadTab<T extends { path: string }>(tabs: T[], groupId: string): T | undefined {
  return tabs.find((t) => t.path.startsWith(`/chats/${encodeURIComponent(groupId)}?thread=`));
}
/** Below this width a thread replaces the chat instead of opening as a split tab beside it. */
const THREAD_SPLIT_MIN_WIDTH = 900;
/**
 * Whether a thread opens in a split tab beside its chat. A phone never does,
 * however wide: a Pro Max held sideways is 956px, but its shell draws one pane,
 * so the split would only sit hidden behind the chat the user is reading.
 */
export function threadOpensBeside(viewportWidth: number, phone: boolean): boolean {
  return !phone && viewportWidth >= THREAD_SPLIT_MIN_WIDTH;
}
export function useThreadParam(groupId: string) {
  const location = useLocation(),
    navigate = useNavigate();
  const phone = useIsMobile();
  const threadId = new URLSearchParams(location.search).get("thread");
  const openThread = useCallback(
    (id: string) => {
      const path = threadPath(groupId, id);
      const store = useTabsStore.getState();
      if (!threadOpensBeside(window.innerWidth, phone) || !store.activeTabId) {
        navigate(path, { state: { threadOrigin: `/chats/${encodeURIComponent(groupId)}` } });
        return;
      }
      const existing = existingThreadTab(store.tabs, groupId);
      if (existing) {
        store.retargetTab(existing.id, { kind: "chat", path, title: "Thread" });
        store.activateTab(existing.id);
      } else store.openTabBeside({ kind: "chat", path, title: "Thread" }, store.activeTabId, { ratio: 0.6 });
    },
    [groupId, navigate, phone],
  );
  const closeThread = useCallback(() => {
    const parent = groupId ? `/chats/${encodeURIComponent(groupId)}` : "/messages";
    const store = useTabsStore.getState();
    if (threadOpensBeside(window.innerWidth, phone)) {
      const own = store.tabs.find((tab) => tab.path === `${location.pathname}${location.search}`);
      const origin = store.tabs.find((tab) => tab.path === parent);
      if (own && origin && own.id !== origin.id) {
        store.closeTab(own.id);
        store.activateTab(origin.id);
        return;
      }
    }
    if (location.state?.threadOrigin === parent) navigate(-1);
    else navigate(parent, { replace: true });
  }, [groupId, navigate, location.pathname, location.search, location.state, phone]);
  return { threadId, openThread, closeThread };
}
