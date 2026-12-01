import { describe, expect, test } from "bun:test";
import {
  accumulateMessageDelta,
  flushPendingMessageDelta,
  MESSAGE_DELTA_FLUSH_INTERVAL_MS,
  type MessageDeltaThrottleState,
} from "../message-delta-throttle.ts";

const EMPTY_STATE: MessageDeltaThrottleState = {
  pendingText: "",
  lastFlushedAtMs: null,
};

describe("accumulateMessageDelta", () => {
  test("flushes the first delta immediately", () => {
    expect(accumulateMessageDelta(EMPTY_STATE, "Hel", 1_000)).toEqual({
      state: {
        pendingText: "",
        lastFlushedAtMs: 1_000,
      },
      flushedText: "Hel",
      nextFlushInMs: null,
    });
  });

  test("buffers per-message text until at least 100ms elapsed, then flushes it together", () => {
    const first = accumulateMessageDelta(EMPTY_STATE, "Hel", 1_000);
    const buffered = accumulateMessageDelta(first.state, "lo", 1_050);
    const flushed = accumulateMessageDelta(buffered.state, "!", 1_000 + MESSAGE_DELTA_FLUSH_INTERVAL_MS);

    expect(buffered.flushedText).toBeNull();
    expect(buffered.state.pendingText).toBe("lo");
    expect(buffered.nextFlushInMs).toBe(50);
    expect(flushed).toEqual({
      state: {
        pendingText: "",
        lastFlushedAtMs: 1_100,
      },
      flushedText: "lo!",
      nextFlushInMs: null,
    });
  });

  test("ignores empty deltas without changing throttle state", () => {
    expect(accumulateMessageDelta(EMPTY_STATE, "", 1_000)).toEqual({
      state: EMPTY_STATE,
      flushedText: null,
      nextFlushInMs: null,
    });
  });

  test("keeps a pending tail until its cadence boundary, then releases it", () => {
    const pending: MessageDeltaThrottleState = {
      pendingText: "lo",
      lastFlushedAtMs: 1_000,
    };

    expect(flushPendingMessageDelta(pending, 1_075)).toEqual({
      state: pending,
      flushedText: null,
      nextFlushInMs: 25,
    });
    expect(flushPendingMessageDelta(pending, 1_100)).toEqual({
      state: {
        pendingText: "",
        lastFlushedAtMs: 1_100,
      },
      flushedText: "lo",
      nextFlushInMs: null,
    });
  });
});
