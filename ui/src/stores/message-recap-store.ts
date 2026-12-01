import { create } from "zustand";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

/**
 * Recaps that arrived live over the session's `message_recap` side event,
 * keyed by assistant message id. A reload reads the recap from the message
 * itself; this store only covers the reply already on screen when the recap
 * was written. Populated by `AgentSessionProvider` alone.
 *
 * RELATIVE imports per AGENTS.md § Conditional gotchas (zustand-adjacent files).
 */

/** Mirrors the worker's MESSAGE_RECAP_EVENT_TYPE (`worker-engine/src/agent/chat-recap.ts`). */
export const MESSAGE_RECAP_EVENT_TYPE = "message_recap";

interface MessageRecapStore {
  byMessageId: Record<string, string>;
  setRecap(messageId: string, recap: string): void;
}

export const useMessageRecapStore = create<MessageRecapStore>((set) => ({
  byMessageId: {},
  setRecap(messageId, recap) {
    set((state) =>
      state.byMessageId[messageId] === recap ? state : { byMessageId: { ...state.byMessageId, [messageId]: recap } },
    );
  },
}));

/** Parse the side-event payload once at the SSE boundary; null when malformed. */
export function parseMessageRecapEvent(payload: unknown): { messageId: string; recap: string } | null {
  if (!payload || typeof payload !== "object") return null;
  const { message_id: messageId, recap } = payload as { message_id?: unknown; recap?: unknown };
  if (typeof messageId !== "string" || !messageId || typeof recap !== "string" || !recap.trim()) return null;
  return { messageId, recap: recap.trim() };
}

/** The recap to show under a reply: the stored one, else one that arrived live. */
export function useMessageRecap(messageId: string, stored: string | undefined): string | null {
  const live = useMessageRecapStore((state) => state.byMessageId[messageId]);
  return stored?.trim() || live || null;
}

registerAuthenticatedStateReset("message-recap-store", () => {
  useMessageRecapStore.setState({ byMessageId: {} });
});
