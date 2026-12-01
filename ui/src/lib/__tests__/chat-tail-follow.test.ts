import { describe, expect, test } from "bun:test";
import {
  buildChatSemanticRevision,
  CHAT_READING_ANCHOR_DATA_ATTRIBUTE,
  CHAT_TAIL_SETTLE_MAX_ATTEMPTS,
  CHAT_TAIL_TOLERANCE_PX,
  CHAT_WORK_PREVIEW_LAYOUT_WILL_CHANGE_EVENT,
  chatTailFollowReducer,
  createChatScrollCorrectionScheduler,
  createChatTailFollowState,
  dispatchChatWorkPreviewLayoutWillChange,
  isApproachingChatTail,
  isWithinChatTail,
  resolveAnchorScrollAdjustment,
  resolveChatScrollBehavior,
  resolveChatTailRecoveryCorrection,
  selectReadingCheckpointIndex,
  shouldResettleChatTail,
} from "../chat-tail-follow";
import type { TurnWorkPreview } from "../turn-work-preview";

function createDispatchSource(): HTMLElement {
  const listeners = new Map<string, Set<EventListener>>();
  return {
    ownerDocument: { defaultView: null },
    addEventListener: (type: string, listener: EventListenerOrEventListenerObject | null) => {
      if (typeof listener !== "function") return;
      const typeListeners = listeners.get(type) ?? new Set<EventListener>();
      typeListeners.add(listener);
      listeners.set(type, typeListeners);
    },
    dispatchEvent: (event: Event) => {
      for (const listener of listeners.get(event.type) ?? []) listener(event);
      return !event.defaultPrevented;
    },
  } as unknown as HTMLElement;
}

describe("chat tail-follow state", () => {
  test("pins the shared reading-anchor data attribute", () => {
    expect(CHAT_READING_ANCHOR_DATA_ATTRIBUTE).toBe("data-chat-reading-anchor-id");
  });

  test("pins and dispatches the scoped pre-layout Work Preview event", () => {
    expect(CHAT_WORK_PREVIEW_LAYOUT_WILL_CHANGE_EVENT).toBe("chat:work-preview-layout-will-change");
    const source = createDispatchSource();
    const received: Event[] = [];
    source.addEventListener(CHAT_WORK_PREVIEW_LAYOUT_WILL_CHANGE_EVENT, (event) => received.push(event));

    dispatchChatWorkPreviewLayoutWillChange(source);

    expect(received).toHaveLength(1);
    expect(received[0]?.bubbles).toBe(true);
    expect(received[0]?.cancelable).toBe(false);
  });

  test("uses the approved inclusive 48px tail tolerance", () => {
    expect(CHAT_TAIL_TOLERANCE_PX).toBe(48);
    expect(isWithinChatTail({ scrollHeight: 1_000, scrollTop: 552, clientHeight: 400 })).toBe(true);
    expect(isWithinChatTail({ scrollHeight: 1_000, scrollTop: 551.9, clientHeight: 400 })).toBe(false);
    expect(isWithinChatTail({ scrollHeight: 300, scrollTop: 0, clientHeight: 400 })).toBe(true);
  });

  test("treats movement toward the tail as programmatic only while following", () => {
    expect(isApproachingChatTail({ followsTail: true, previousScrollTop: 2_948, scrollTop: 2_980 })).toBe(true);
    expect(isApproachingChatTail({ followsTail: true, previousScrollTop: 2_980, scrollTop: 2_948 })).toBe(false);
    expect(isApproachingChatTail({ followsTail: true, previousScrollTop: 2_980, scrollTop: 2_980 })).toBe(false);
    expect(isApproachingChatTail({ followsTail: false, previousScrollTop: 2_948, scrollTop: 2_980 })).toBe(false);
  });

  test("counts semantic revisions only while the reader is in history", () => {
    let state = createChatTailFollowState("session-1", "revision-1");
    state = chatTailFollowReducer(state, { type: "scroll", isWithinTail: false });
    state = chatTailFollowReducer(state, { type: "semantic_revision", revision: "revision-1" });
    expect(state.pendingSemanticUpdates).toBe(0);

    state = chatTailFollowReducer(state, { type: "semantic_revision", revision: "revision-2" });
    state = chatTailFollowReducer(state, { type: "semantic_revision", revision: "revision-2" });
    state = chatTailFollowReducer(state, { type: "semantic_revision", revision: "revision-3" });
    expect(state).toMatchObject({ followsTail: false, pendingSemanticUpdates: 2 });
  });

  test("a scroll that changes nothing keeps the same state, so the chat page does not re-render", () => {
    const live = createChatTailFollowState("session-1", "revision-1");
    expect(chatTailFollowReducer(live, { type: "scroll", isWithinTail: true })).toBe(live);

    const reading = chatTailFollowReducer(live, { type: "scroll", isWithinTail: false });
    expect(reading).toMatchObject({ followsTail: false });
    expect(chatTailFollowReducer(reading, { type: "scroll", isWithinTail: false })).toBe(reading);

    const behind = chatTailFollowReducer(reading, { type: "semantic_revision", revision: "revision-2" });
    expect(chatTailFollowReducer(behind, { type: "scroll", isWithinTail: true })).toMatchObject({
      followsTail: true,
      pendingSemanticUpdates: 0,
    });
  });

  test("tail followers stay live and Back to live clears the count", () => {
    let state = createChatTailFollowState("session-1", "revision-1");
    state = chatTailFollowReducer(state, { type: "semantic_revision", revision: "revision-2" });
    expect(state).toMatchObject({ followsTail: true, pendingSemanticUpdates: 0 });

    state = chatTailFollowReducer(state, { type: "pause" });
    state = chatTailFollowReducer(state, { type: "semantic_revision", revision: "revision-3" });
    expect(state.pendingSemanticUpdates).toBe(1);

    state = chatTailFollowReducer(state, { type: "back_to_live" });
    expect(state).toMatchObject({ followsTail: true, pendingSemanticUpdates: 0 });
  });

  test("a session change resets history intent and adopts replay without counting it", () => {
    const historical = {
      ...createChatTailFollowState("session-1", "revision-1"),
      followsTail: false,
      pendingSemanticUpdates: 7,
    };
    expect(
      chatTailFollowReducer(historical, {
        type: "reset_session",
        sessionKey: "session-2",
        revision: "replay-final",
      }),
    ).toEqual(createChatTailFollowState("session-2", "replay-final"));
  });
});

describe("semantic revision", () => {
  test("ignores transport-only differences but changes for narration, evidence, and state", () => {
    const base = preview();
    const baseNarration = base.narration;
    if (!baseNarration) throw new Error("fixture narration is required");
    expect(buildChatSemanticRevision([base])).toBe(buildChatSemanticRevision([{ ...base }]));
    expect(
      buildChatSemanticRevision([{ ...base, narration: { ...baseNarration, text: "A complete sentence." } }]),
    ).not.toBe(buildChatSemanticRevision([base]));
    expect(buildChatSemanticRevision([{ ...base, evidenceRevision: "tool-1:done" }])).not.toBe(
      buildChatSemanticRevision([base]),
    );
    expect(buildChatSemanticRevision([{ ...base, status: "completed" }])).not.toBe(buildChatSemanticRevision([base]));
  });

  test("uses only the latest turn and does not tick for live duration", () => {
    const first = preview({ id: "work-preview:first", durationMs: null });
    const latest = preview({ id: "work-preview:latest", durationMs: null });
    const revision = buildChatSemanticRevision([first, latest]);
    expect(revision).toContain("work-preview:latest");
    expect(revision).not.toContain("work-preview:first");
    expect(buildChatSemanticRevision([{ ...latest, startedAtMs: 2_000 }])).toBe(revision);
  });
});

describe("scroll corrections", () => {
  test("corrects stable anchors only when drift exceeds two pixels", () => {
    expect(resolveAnchorScrollAdjustment(120, 121.9)).toBe(0);
    expect(resolveAnchorScrollAdjustment(120, 122)).toBe(0);
    expect(resolveAnchorScrollAdjustment(120, 122.1)).toBeCloseTo(2.1);
    expect(resolveAnchorScrollAdjustment(120, 116)).toBe(-4);
  });

  test("selects the checkpoint nearest the reading origin only when it is nearby", () => {
    expect(selectReadingCheckpointIndex([-136, 99.5], 720)).toBe(1);
    expect(selectReadingCheckpointIndex([-50, 120], 720)).toBe(0);
    expect(selectReadingCheckpointIndex([-400, 300], 720)).toBeNull();
  });

  test("coalesces resize and semantic requests into one frame with tail priority", () => {
    const frames: FrameRequestCallback[] = [];
    const runs: string[] = [];
    const scheduler = createChatScrollCorrectionScheduler({
      requestFrame: (callback) => {
        frames.push(callback);
        return frames.length;
      },
      cancelFrame: () => {},
      run: (kind) => runs.push(kind),
    });

    scheduler.request("anchor");
    scheduler.request("tail");
    scheduler.request("anchor");
    expect(frames).toHaveLength(1);
    frames[0]?.(0);
    expect(runs).toEqual(["tail"]);
  });

  test("prefers semantic tail movement over resize stabilization in the same frame", () => {
    const frames: FrameRequestCallback[] = [];
    const runs: string[] = [];
    const scheduler = createChatScrollCorrectionScheduler({
      requestFrame: (callback) => {
        frames.push(callback);
        return frames.length;
      },
      cancelFrame: () => {},
      run: (kind) => runs.push(kind),
    });

    scheduler.request("tail");
    scheduler.request("semantic_tail");
    scheduler.request("anchor");
    expect(frames).toHaveLength(1);
    frames[0]?.(0);
    expect(runs).toEqual(["semantic_tail"]);
  });

  test("explicit Back to live wins a pending automatic correction", () => {
    const frames: FrameRequestCallback[] = [];
    const runs: string[] = [];
    const scheduler = createChatScrollCorrectionScheduler({
      requestFrame: (callback) => {
        frames.push(callback);
        return frames.length;
      },
      cancelFrame: () => {},
      run: (kind) => runs.push(kind),
    });

    scheduler.request("anchor");
    scheduler.request("explicit_tail");
    frames[0]?.(0);
    expect(runs).toEqual(["explicit_tail"]);
  });

  test("flush runs the highest-priority pending correction now and cancels its frame", () => {
    const frames: FrameRequestCallback[] = [];
    const cancelled: number[] = [];
    const runs: string[] = [];
    const scheduler = createChatScrollCorrectionScheduler({
      requestFrame: (callback) => {
        frames.push(callback);
        return frames.length;
      },
      cancelFrame: (frameId) => cancelled.push(frameId),
      run: (kind) => runs.push(kind),
    });

    scheduler.request("semantic_tail");
    scheduler.flush("anchor");
    expect(runs).toEqual(["semantic_tail"]);
    expect(cancelled).toEqual([1]);

    // The cancelled frame never runs a second correction, and later requests schedule afresh.
    scheduler.request("anchor");
    expect(frames).toHaveLength(2);
    frames[1]?.(0);
    expect(runs).toEqual(["semantic_tail", "anchor"]);
  });

  test("flush with nothing pending runs the given kind without scheduling a frame", () => {
    const frames: FrameRequestCallback[] = [];
    const runs: string[] = [];
    const scheduler = createChatScrollCorrectionScheduler({
      requestFrame: (callback) => {
        frames.push(callback);
        return frames.length;
      },
      cancelFrame: () => {},
      run: (kind) => runs.push(kind),
    });

    scheduler.flush("tail");
    expect(runs).toEqual(["tail"]);
    expect(frames).toHaveLength(0);
  });

  test("animates only semantic and explicit tail movement outside reduced motion", () => {
    expect(resolveChatScrollBehavior("semantic_tail", false)).toBe("smooth");
    expect(resolveChatScrollBehavior("semantic_tail", true)).toBe("auto");
    expect(resolveChatScrollBehavior("explicit_tail", false)).toBe("smooth");
    expect(resolveChatScrollBehavior("tail", false)).toBe("auto");
    expect(resolveChatScrollBehavior("anchor", false)).toBe("auto");
  });

  test("recovers exactly once when a hidden chat becomes visible again", () => {
    expect(resolveChatTailRecoveryCorrection(false, true, true)).toBeNull();
    expect(resolveChatTailRecoveryCorrection(true, true, false)).toBeNull();
    expect(resolveChatTailRecoveryCorrection(true, false, true)).toBe("tail");
    expect(resolveChatTailRecoveryCorrection(true, false, false)).toBe("anchor");
    expect(resolveChatTailRecoveryCorrection(false, false, true)).toBeNull();
  });
});

function preview(overrides: Partial<TurnWorkPreview> = {}): TurnWorkPreview {
  return {
    id: "work-preview:root",
    rootUserEnvelopeId: "root",
    sessionId: "session-1",
    status: "working",
    narration: {
      text: "Reviewing the project.",
      truncated: false,
      redacted: false,
      omitted: { chars: 0, lines: 0 },
    },
    routineGroups: [],
    consequentialEnvelopes: [],
    consumedEnvelopeIds: [],
    evidenceRevision: "",
    summaryText: "Reviewed 1 file",
    startedAtMs: 1_000,
    durationMs: null,
    announcement: {
      stateKey: "work-preview:root:working",
      stateText: "Working",
      blockingText: null,
      blockingEventId: null,
    },
    ...overrides,
  };
}

describe("shouldResettleChatTail", () => {
  const settling = {
    followsTail: true,
    readerActive: false,
    distanceFromTail: 24,
    now: 1_000,
    settleUntil: 1_400,
    attempts: 0,
  };

  test("pins again a follower left short of the bottom inside the settle window", () => {
    expect(shouldResettleChatTail(settling)).toBe(true);
  });

  test("treats a sub-pixel remainder on a dense screen as the bottom", () => {
    expect(shouldResettleChatTail({ ...settling, distanceFromTail: 1 })).toBe(false);
    expect(shouldResettleChatTail({ ...settling, distanceFromTail: 0.4 })).toBe(false);
    expect(shouldResettleChatTail({ ...settling, distanceFromTail: -200 })).toBe(false);
  });

  test("never moves a reader who is reading history or touching the chat", () => {
    expect(shouldResettleChatTail({ ...settling, followsTail: false })).toBe(false);
    expect(shouldResettleChatTail({ ...settling, readerActive: true })).toBe(false);
  });

  test("stops once the window closes or the attempts run out", () => {
    expect(shouldResettleChatTail({ ...settling, now: 1_401 })).toBe(false);
    expect(shouldResettleChatTail({ ...settling, attempts: CHAT_TAIL_SETTLE_MAX_ATTEMPTS })).toBe(false);
  });
});
