export const MESSAGE_DELTA_FLUSH_INTERVAL_MS = 100;

export interface MessageDeltaThrottleState {
  pendingText: string;
  lastFlushedAtMs: number | null;
}

export interface MessageDeltaThrottleResult {
  state: MessageDeltaThrottleState;
  flushedText: string | null;
  nextFlushInMs: number | null;
}

function resolvePendingMessageDelta(state: MessageDeltaThrottleState, nowMs: number): MessageDeltaThrottleResult {
  if (!state.pendingText) {
    return { state, flushedText: null, nextFlushInMs: null };
  }

  if (state.lastFlushedAtMs !== null) {
    const elapsedMs = nowMs - state.lastFlushedAtMs;
    if (elapsedMs < MESSAGE_DELTA_FLUSH_INTERVAL_MS) {
      return {
        state,
        flushedText: null,
        nextFlushInMs: MESSAGE_DELTA_FLUSH_INTERVAL_MS - elapsedMs,
      };
    }
  }

  return {
    state: {
      pendingText: "",
      lastFlushedAtMs: nowMs,
    },
    flushedText: state.pendingText,
    nextFlushInMs: null,
  };
}

/**
 * Accumulate one provider text delta and decide whether its message may flush.
 *
 * The caller owns one state value per provider message. The first delta is
 * visible immediately; later deltas are coalesced until the 100ms boundary,
 * with `nextFlushInMs` telling the caller when to schedule a pending flush.
 */
export function accumulateMessageDelta(
  state: MessageDeltaThrottleState,
  textDelta: string,
  nowMs: number,
): MessageDeltaThrottleResult {
  if (!textDelta) return { state, flushedText: null, nextFlushInMs: null };

  return resolvePendingMessageDelta(
    {
      ...state,
      pendingText: state.pendingText + textDelta,
    },
    nowMs,
  );
}

/** Resolve a timer-backed pending flush without adding another provider delta. */
export function flushPendingMessageDelta(state: MessageDeltaThrottleState, nowMs: number): MessageDeltaThrottleResult {
  return resolvePendingMessageDelta(state, nowMs);
}
