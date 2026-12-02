import { create } from "zustand";
import type { AgentEventEnvelope } from "../api/agent-session";
import { snakeToCamel } from "../api/case";
import { fetchSessionMessages, type SessionMessagesPage } from "../api/session-messages";
import { parseTurnResult, pickResult, TURN_RESULT_EVENT_TYPE, type TurnResult } from "../api/turn-result";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

/**
 * Results that arrived live over the session's `message_result` side event,
 * keyed by assistant message id. A reload reads the result from the message
 * itself; this store only covers the reply already on screen when the result
 * was written. Populated by `AgentSessionProvider` alone.
 *
 * RELATIVE imports per AGENTS.md § Conditional gotchas (zustand-adjacent files).
 */

export { TURN_RESULT_EVENT_TYPE };

/**
 * Which reply holds a chat's newest and oldest drawn result card. Several chats can stay
 * mounted at once (tabs), so this is kept per chat, never as one shared slot.
 */
export interface ResultSlots {
  historyLatest: string | null;
  liveLatest: string | null;
  historyFirst: string | null;
  liveFirst: string | null;
}

const NO_SLOTS: ResultSlots = { historyLatest: null, liveLatest: null, historyFirst: null, liveFirst: null };

interface MessageResultStore {
  byMessageId: Record<string, TurnResult>;
  /**
   * Per chat: the newest and oldest reply with a drawn card in the earlier sessions
   * (history) and in the session on screen (live). Each renderer reports its own half;
   * only the newest card offers next steps and only the oldest celebrates.
   */
  slotsByTask: Record<string, ResultSlots>;
  setResult(messageId: string, result: TurnResult): void;
  setSlots(taskId: string, patch: Partial<ResultSlots>): void;
}

export const useMessageResultStore = create<MessageResultStore>((set) => ({
  byMessageId: {},
  slotsByTask: {},
  setResult(messageId, result) {
    set((state) => ({ byMessageId: { ...state.byMessageId, [messageId]: result } }));
  },
  setSlots(taskId, patch) {
    set((state) => {
      const current = state.slotsByTask[taskId] ?? NO_SLOTS;
      const next = { ...current, ...patch };
      const same = (Object.keys(next) as (keyof ResultSlots)[]).every((key) => next[key] === current[key]);
      return same ? state : { slotsByTask: { ...state.slotsByTask, [taskId]: next } };
    });
  },
}));

/** Whether this reply holds the newest result card of its chat. */
export function useIsLatestResult(taskId: string | undefined, messageId: string): boolean {
  return useMessageResultStore((state) => {
    const slots = taskId ? state.slotsByTask[taskId] : undefined;
    return (slots?.liveLatest ?? slots?.historyLatest) === messageId;
  });
}

/** Whether this reply holds the first result card the chat ever drew. */
export function useIsFirstResult(taskId: string | undefined, messageId: string): boolean {
  return useMessageResultStore((state) => {
    const slots = taskId ? state.slotsByTask[taskId] : undefined;
    return (slots?.historyFirst ?? slots?.liveFirst) === messageId;
  });
}

/** Parse the side-event payload once at the SSE boundary; null when malformed. */
export function parseMessageResultEvent(payload: unknown): { messageId: string; result: TurnResult } | null {
  if (!payload || typeof payload !== "object") return null;
  const { message_id: messageId, result } = payload as { message_id?: unknown; result?: unknown };
  if (typeof messageId !== "string" || !messageId) return null;
  // The wire is snake_case; the card reads camelCase like every other payload.
  const parsed = parseTurnResult(snakeToCamel(result));
  return parsed ? { messageId, result: parsed } : null;
}

/** How many seqs behind the resume point a reconnect re-reads; a reply that missed its card is the last one or two. */
export const RESULT_RECONCILE_SEQ_WINDOW = 200;

/**
 * After a stream connects, read the stored results of the replies it already delivered and keep any the live
 * event missed. The `message_result` event is ephemeral and the server sends side events only after replay, so
 * a drop (or a result stored before the stream attached) would otherwise leave the card missing until the chat
 * is reopened. Two bounded reads, each at most `RESULT_RECONCILE_SEQ_WINDOW` seqs: the window behind the resume
 * point (replies delivered before the drop) and the window behind `replayedToSeq`, where the server's replay
 * ended (replies it replayed from storage). A resume point of 0 has no delivered reply of its own; its replay
 * window is still read. Returns how many results it adopted. `onStoredEnvelope` sees every row read, so a
 * caller can adopt another kind of row the stream could not replay (an Instant Read note below the resume point).
 */
export async function reconcileMessageResults(
  sessionId: string,
  resumedAfterSeq: number,
  fetchPage: (sessionId: string, range: { fromSeq: number; toSeq: number }) => Promise<SessionMessagesPage> = (
    id,
    range,
  ) => fetchSessionMessages(id, range),
  replayedToSeq = resumedAfterSeq,
  onStoredEnvelope: (envelope: AgentEventEnvelope) => void = () => {},
): Promise<number> {
  const resumed = Number.isSafeInteger(resumedAfterSeq) && resumedAfterSeq > 0 ? resumedAfterSeq : 0;
  const replayedTo = Number.isSafeInteger(replayedToSeq) ? Math.max(resumed, replayedToSeq) : resumed;
  const ranges: Array<{ fromSeq: number; toSeq: number }> = [];
  if (resumed >= 1) ranges.push({ fromSeq: Math.max(0, resumed - RESULT_RECONCILE_SEQ_WINDOW), toSeq: resumed });
  if (replayedTo > resumed) {
    ranges.push({ fromSeq: Math.max(resumed + 1, replayedTo - RESULT_RECONCILE_SEQ_WINDOW), toSeq: replayedTo });
  }
  let adopted = 0;
  for (const range of ranges) {
    const page = await fetchPage(sessionId, range);
    for (const envelope of page.messages) {
      onStoredEnvelope(envelope);
      if (envelope.messageType !== "message" || envelope.content.type !== "message") continue;
      if (envelope.content.role !== "assistant" || !envelope.content.result) continue;
      const known = useMessageResultStore.getState().byMessageId[envelope.id];
      const best = pickResult(known, envelope.content.result);
      if (best && best !== known) {
        useMessageResultStore.getState().setResult(envelope.id, best);
        adopted += 1;
      }
    }
  }
  return adopted;
}

/** The result to show under a reply: the live one or the stored one, whichever is newer (see `pickResult`). */
export function useMessageResult(messageId: string, stored: TurnResult | undefined): TurnResult | null {
  const live = useMessageResultStore((state) => state.byMessageId[messageId]);
  return pickResult(live, stored);
}

registerAuthenticatedStateReset("message-result-store", () => {
  useMessageResultStore.setState({ byMessageId: {}, slotsByTask: {} });
});
