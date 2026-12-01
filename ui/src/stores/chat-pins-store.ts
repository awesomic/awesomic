import { create } from "zustand";
import { setChatPinned } from "../api/chats";
import { setTaskPinned } from "../api/tasks";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

/** A star toggled in this session. */
export interface ChatPinOverride {
  pinned: boolean;
  /** When the server confirmed it; a toggle still in flight is newer than any list. */
  settledAt: number;
}

const EMPTY_OVERRIDES: Record<string, ChatPinOverride> = {};

interface ChatPinsState {
  /**
   * Stars toggled in this session, by task id. They win over a list requested
   * before the toggle settled, so a chat does not jump back while lists catch up.
   */
  overrides: Record<string, ChatPinOverride>;
  /** `kind` is the chat's kind when it is a people chat (dm, group_chat, thread); agent chats leave it out. */
  togglePinned: (taskId: string, pinned: boolean, kind?: string) => Promise<void>;
  reset: () => void;
}

function withOverride(
  overrides: Record<string, ChatPinOverride>,
  taskId: string,
  override: ChatPinOverride | undefined,
): Record<string, ChatPinOverride> {
  const next = { ...overrides };
  if (override === undefined) delete next[taskId];
  else next[taskId] = override;
  return next;
}

/** A pin goes to the endpoint of the chat's kind: people chats are not board tasks. */
function pinChat(id: string, pinned: boolean, kind?: string) {
  return kind && kind !== "agent" ? setChatPinned(id, pinned) : setTaskPinned(id, pinned);
}

export function createChatPinsStore(
  deps: {
    setTaskPinned: (taskId: string, pinned: boolean, kind?: string) => Promise<{ pinned: boolean }>;
    now?: () => number;
  } = { setTaskPinned: pinChat },
) {
  const now = deps.now ?? Date.now;
  let generation = 0;
  let operations = 0;
  // Only the newest toggle of a chat may settle it: answers can arrive out of order.
  const latestOperation = new Map<string, number>();
  // What the server last confirmed per chat, from the newest toggle it answered;
  // a refused toggle goes back to this, never to another toggle still in flight.
  const confirmed = new Map<string, { override: ChatPinOverride; operation: number }>();
  return create<ChatPinsState>()((set, get) => ({
    overrides: EMPTY_OVERRIDES,

    togglePinned: async (taskId, pinned, kind) => {
      const operationGeneration = generation;
      const operation = ++operations;
      latestOperation.set(taskId, operation);
      const current = get().overrides[taskId];
      if (current && Number.isFinite(current.settledAt) && !confirmed.has(taskId)) {
        confirmed.set(taskId, { override: current, operation: 0 });
      }
      const isCurrent = () => operationGeneration === generation && latestOperation.get(taskId) === operation;
      // Optimistic: the row moves now and moves back if the server refuses.
      set((state) => ({
        overrides: withOverride(state.overrides, taskId, { pinned, settledAt: Number.POSITIVE_INFINITY }),
      }));
      try {
        const response = await deps.setTaskPinned(taskId, pinned, kind);
        if (operationGeneration !== generation) return;
        const settled = { pinned: response.pinned, settledAt: now() };
        // An older toggle's answer still counts as confirmed; only the newest one moves the row.
        if ((confirmed.get(taskId)?.operation ?? -1) < operation)
          confirmed.set(taskId, { override: settled, operation });
        if (!isCurrent()) return;
        set((state) => ({ overrides: withOverride(state.overrides, taskId, settled) }));
      } catch (error) {
        if (isCurrent()) {
          set((state) => ({ overrides: withOverride(state.overrides, taskId, confirmed.get(taskId)?.override) }));
        }
        throw error;
      }
    },

    reset: () => {
      generation += 1;
      latestOperation.clear();
      confirmed.clear();
      set({ overrides: EMPTY_OVERRIDES });
    },
  }));
}

export const useChatPinsStore = createChatPinsStore();

registerAuthenticatedStateReset("chat-pins-store", () => {
  useChatPinsStore.getState().reset();
});
