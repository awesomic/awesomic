import { useCallback, useSyncExternalStore } from "react";
import { subscribeUserChatEvents } from "@/api/chat-events";
import type { InboxRow, NeedsYouByZone } from "@/api/chat-v1-types";
import { getInbox } from "@/api/chats";
import { isChatV1Enabled } from "@/lib/chat-v1";
import { useAuthStore } from "@/stores/auth-store";

type State = { rows: InboxRow[]; needsYou: number; byZone: NeedsYouByZone; nextCursor: string | null; error: boolean };
const NO_ZONES: NeedsYouByZone = { tasks: 0, messages: 0, messagesDot: 0 };
const empty: State = { rows: [], needsYou: 0, byZone: NO_ZONES, nextCursor: null, error: false };
const cache = new Map<
  string,
  { state: State; listeners: Set<() => void>; pending: Promise<void> | null; generation: number }
>();
export function useNeedsYou() {
  const user = useAuthStore((s) => s.user),
    token = useAuthStore((s) => s.token),
    access = useAuthStore((s) => s.accessGeneration);
  const enabled = isChatV1Enabled(user),
    key = enabled ? `${user?.id}:${access}` : "";
  let found = cache.get(key);
  if (!found) {
    found = { state: empty, listeners: new Set(), pending: null, generation: 0 };
    cache.set(key, found);
  }
  const entry = found;
  const refresh = useCallback(
    (cursor?: string) => {
      if (!key || entry.pending) return entry.pending ?? Promise.resolve();
      const generation = entry.generation;
      entry.pending = getInbox(cursor)
        .then(
          (result) => {
            if (generation !== entry.generation) return;
            entry.state = {
              ...result,
              rows: cursor ? [...entry.state.rows, ...result.rows] : result.rows,
              error: false,
            };
            for (const l of entry.listeners) l();
          },
          () => {
            if (generation !== entry.generation) return;
            entry.state = { ...empty, error: true };
            for (const l of entry.listeners) l();
          },
        )
        .finally(() => {
          if (generation === entry.generation) entry.pending = null;
        });
      return entry.pending;
    },
    [key, entry],
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!key) return () => {};
      entry.listeners.add(listener);
      if (entry.listeners.size === 1) {
        void refresh();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const changed = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            if (entry.pending)
              void entry.pending.then(() => {
                if (entry.listeners.size) void refresh();
              });
            else void refresh();
          }, 150);
        };
        const unsub = token
          ? subscribeUserChatEvents(token, (e) => {
              if (["badges_stale", "reconnected", "chat_activity", "work_item_changed"].includes(e.type)) changed();
            })
          : () => {};
        const poll = () => {
          if (document.visibilityState === "visible") changed();
        };
        const interval = setInterval(poll, 30000);
        document.addEventListener("visibilitychange", poll);
        window.addEventListener("studio:chat-notifications-changed", changed);
        const cleanup = () => {
          unsub();
          clearTimeout(timer);
          clearInterval(interval);
          document.removeEventListener("visibilitychange", poll);
          window.removeEventListener("studio:chat-notifications-changed", changed);
        };
        cleanups.set(key, cleanup);
      }
      return () => {
        entry.listeners.delete(listener);
        if (!entry.listeners.size) {
          cleanups.get(key)?.();
          cleanups.delete(key);
          entry.generation++;
          entry.pending = null;
          entry.state = empty;
        }
      };
    },
    [key, entry, refresh, token],
  );
  const state = useSyncExternalStore(
    subscribe,
    () => (key ? entry.state : empty),
    () => empty,
  );
  return {
    ...state,
    enabled,
    refresh: () => refresh(),
    loadMore: () => (state.nextCursor ? refresh(state.nextCursor) : Promise.resolve()),
  };
}
const cleanups = new Map<string, () => void>();
