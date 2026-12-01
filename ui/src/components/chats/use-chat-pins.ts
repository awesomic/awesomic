import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Msg } from "@/api/chat-v1-types";
import { getChatPins, setChatMessagePin } from "@/api/chats";
import { type PinView, pinOf, withoutPin, withPinState } from "./pin-state";

/** The previous release's worker lists at most this many pins and sends no `complete`. */
const LEGACY_PIN_LIST_LIMIT = 50;

const EMPTY: PinView = { pins: [], complete: false, unpinned: new Set() };

/** `view` with `message` in its new pin state, remembering a local unpin until a complete list arrives. */
function applyPin(view: PinView, message: Msg): PinView {
  const unpinned = new Set(view.unpinned);
  if (pinOf(message)) unpinned.delete(message.id);
  else unpinned.add(message.id);
  return { ...view, pins: withPinState(view.pins, message), unpinned };
}

/**
 * A people chat's pinned messages. `reload` re-reads the list (the page calls it with every
 * conversation refresh); `toggle` pins or unpins at once and keeps the server's answer, or puts
 * the old state back and calls `onError` when the request fails. While a message's request is
 * open, another toggle of it is ignored — also after leaving the chat and coming back — so two
 * answers can never land out of order. A list read of a chat that was open at any point while a
 * toggle in that chat was open is dropped: it may predate that change. Once the open chat's last
 * toggle settles, its list is read again. `failed` is true while the open chat's latest list read
 * failed: the last list that answered stays, but it no longer speaks for pins it does not hold,
 * and the header keeps a way to read it again.
 */
export function useChatPins(
  chatId: string | undefined,
  viewer: { id: string; name: string | null } | null,
  onError: () => void,
) {
  const [view, setView] = useState<PinView>(EMPTY);
  // True while the open chat's latest list read failed: an empty or cached list then means
  // "unknown", not "nothing more pinned", so the header keeps a way to retry.
  const [failed, setFailed] = useState(false);
  const ticket = useRef(0);
  // Open requests as "chatId:messageId", kept across chat switches until each one settles.
  const pending = useRef(new Set<string>());
  const activeChat = useRef(chatId);
  activeChat.current = chatId;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new chat starts from an empty list.
  useEffect(() => {
    ticket.current++;
    setView(EMPTY);
    setFailed(false);
  }, [chatId]);
  const reload = useCallback(async () => {
    if (!chatId) return;
    const mine = ++ticket.current;
    try {
      const { messages, complete } = await getChatPins(chatId);
      const toggling = [...pending.current].some((key) => key.startsWith(`${chatId}:`));
      if (mine !== ticket.current || activeChat.current !== chatId || toggling) return;
      setFailed(false);
      // The previous release's worker sends no `complete`: its list is whole unless it hit its cap,
      // which a newer worker may have pinned past before a rollback.
      const whole = complete ?? messages.length < LEGACY_PIN_LIST_LIMIT;
      setView((old) => ({ pins: messages, complete: whole, unpinned: whole ? new Set() : old.unpinned }));
    } catch {
      // A pin made elsewhere may be missing from the last list that answered, so it stays shown but
      // stops counting as whole: feed rows the list does not hold keep their own pin, rows it holds
      // keep the listed pin until a read succeeds, and the header offers a
      // retry instead of hiding as if nothing were pinned. A read a newer one replaced says nothing.
      if (mine !== ticket.current || activeChat.current !== chatId) return;
      setFailed(true);
      setView((old) => (old.complete ? { ...old, complete: false } : old));
    }
  }, [chatId]);
  const toggle = useCallback(
    async (message: Msg) => {
      const key = `${chatId}:${message.id}`;
      if (!chatId || pending.current.has(key)) return;
      pending.current.add(key);
      ticket.current++;
      const pinning = !pinOf(message);
      const optimistic: Msg = pinning
        ? {
            ...message,
            pin: { byUserId: viewer?.id ?? null, byName: viewer?.name ?? "You", at: new Date().toISOString() },
          }
        : withoutPin(message);
      setView((old) => applyPin(old, optimistic));
      try {
        const { message: saved } = await setChatMessagePin(chatId, message.id, pinning);
        if (activeChat.current === chatId) setView((old) => applyPin(old, saved));
      } catch {
        if (activeChat.current !== chatId) return;
        setView((old) => applyPin(old, message));
        onError();
      } finally {
        pending.current.delete(key);
        // Only this chat's list reads can predate the change; another chat's read stands.
        if (activeChat.current === chatId) ticket.current++;
        // Any read dropped meanwhile, whatever order it answers in, is replaced by one fresh read.
        const settled = ![...pending.current].some((open) => open.startsWith(`${chatId}:`));
        if (settled && activeChat.current === chatId) void reload();
      }
    },
    [chatId, viewer?.id, viewer?.name, onError, reload],
  );
  return useMemo(() => ({ view, pins: view.pins, failed, reload, toggle }), [view, failed, reload, toggle]);
}
