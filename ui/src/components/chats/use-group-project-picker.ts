import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatDetail } from "../../api/chat-v1-types";
import type { ConnectProjectReason } from "./ConnectProjectDialog";

interface Waiting {
  chatId: string;
  resolve: (chat: ChatDetail | null) => void;
}

/**
 * The project picker of one group: opened from the header chip, or by an agent call that waits
 * for a project. It belongs to the chat it opened in. Leaving that chat closes it and answers a
 * waiting agent call with null, so a project picked later can never land on another group and a
 * stale send never resumes.
 */
export function useGroupProjectPicker(chatId: string | undefined) {
  const [opened, setOpened] = useState<{ chatId: string; reason: ConnectProjectReason } | null>(null);
  const waiting = useRef<Waiting | null>(null);
  const settle = useCallback((connected: ChatDetail | null) => {
    const call = waiting.current;
    waiting.current = null;
    // Only the group the call waited for answers it.
    call?.resolve(connected && connected.id === call.chatId ? connected : null);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: leaving the chat (a new chatId) runs the cleanup.
  useEffect(
    () => () => {
      settle(null);
      setOpened(null);
    },
    [chatId, settle],
  );
  const openFor = useCallback(
    (reason: ConnectProjectReason) => {
      if (!chatId) return;
      settle(null);
      setOpened({ chatId, reason });
    },
    [chatId, settle],
  );
  const request = useCallback(
    () =>
      new Promise<ChatDetail | null>((resolve) => {
        if (!chatId) return resolve(null);
        openFor("agent");
        waiting.current = { chatId, resolve };
      }),
    [chatId, openFor],
  );
  // Bound to the chat of the render that handed it out: a palette from a chat the viewer already
  // left (its connect finishing late) closes nothing and answers nothing in the current chat.
  const close = useCallback(
    (connected: ChatDetail | null) => {
      if (waiting.current && waiting.current.chatId !== chatId) return;
      settle(connected);
      setOpened((open) => (open && open.chatId === chatId ? null : open));
    },
    [chatId, settle],
  );
  const manage = useCallback(() => openFor("manage"), [openFor]);
  const current = opened && opened.chatId === chatId ? opened : null;
  const reason: ConnectProjectReason = current?.reason ?? "manage";
  return { open: current !== null, reason, manage, request, close };
}
