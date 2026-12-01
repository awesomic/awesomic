import { describe, expect, test } from "bun:test";
import type { AgentSessionStatus } from "@/api/agent-session";
import {
  awaitingBoundaryForCommittedCompaction,
  compactRequestAfterConfirmedCancel,
  countCompactionEligibleMessages,
  deriveContextCompactionState,
  describeContextCompactionFailure,
  hasObservedContextCompactionBoundary,
  isContextCompactionFailureRetryable,
  latestDeferredCompactionTerminalSeq,
  resolveDeferredCompactionTimeline,
  shouldApplyCompactionHydration,
} from "../context-compaction-state";

const IDLE_INPUT = {
  editPermission: "editor",
  projectArchived: false,
  sessionStatus: "idle" as AgentSessionStatus,
  deferredPending: false,
  awaitingBoundary: false,
  awaitingBoundaryPublishFailed: false,
  localCompacting: false,
  requestResult: null,
  eligible: true,
} as const;

describe("deriveContextCompactionState", () => {
  test("applies the approved precedence from permission through eligible idle", () => {
    expect(deriveContextCompactionState({ ...IDLE_INPUT, editPermission: "unknown" }).kind).toBe("permission_unknown");
    expect(deriveContextCompactionState({ ...IDLE_INPUT, editPermission: "viewer" }).kind).toBe("read_only");
    expect(deriveContextCompactionState({ ...IDLE_INPUT, projectArchived: true }).kind).toBe("archived");
    expect(deriveContextCompactionState({ ...IDLE_INPUT, deferredPending: true }).kind).toBe("deferred");
    expect(deriveContextCompactionState({ ...IDLE_INPUT, awaitingBoundary: true }).kind).toBe("reconciling");
    expect(deriveContextCompactionState({ ...IDLE_INPUT, localCompacting: true }).kind).toBe("compacting");
    expect(deriveContextCompactionState({ ...IDLE_INPUT, sessionStatus: "compacting" }).kind).toBe("compacting");
    expect(deriveContextCompactionState({ ...IDLE_INPUT, sessionStatus: "queued" }).kind).toBe("busy");
    expect(deriveContextCompactionState({ ...IDLE_INPUT, sessionStatus: "running" }).kind).toBe("busy");
    expect(deriveContextCompactionState({ ...IDLE_INPUT, sessionStatus: "awaiting_user" }).kind).toBe("awaiting_user");
    expect(
      deriveContextCompactionState({
        ...IDLE_INPUT,
        requestResult: { kind: "failure", reason: "Context compaction timed out. Try again.", retryable: true },
      }).kind,
    ).toBe("failure");
    expect(
      deriveContextCompactionState({
        ...IDLE_INPUT,
        requestResult: { kind: "noop", reason: "not_enough_messages" },
      }).kind,
    ).toBe("insufficient");
    expect(deriveContextCompactionState({ ...IDLE_INPUT, eligible: false }).kind).toBe("insufficient");
    expect(deriveContextCompactionState(IDLE_INPUT).kind).toBe("eligible");
  });

  test("busy copy is truthful before deferred compaction exists", () => {
    const state = deriveContextCompactionState({ ...IDLE_INPUT, sessionStatus: "running" });
    expect(state.actionLabel).toBe("Compact before the agent continues");
    expect(state.action).toBe("schedule");
    expect(state.actionDisabled).toBe(false);
    expect(state.canCompact).toBe(true);
  });

  test("a durable pending request exposes cancel only for its exact request id", () => {
    const state = deriveContextCompactionState({
      ...IDLE_INPUT,
      sessionStatus: "running",
      deferredPending: true,
    });
    expect(state).toMatchObject({
      kind: "deferred",
      action: "cancel",
      actionLabel: "Cancel scheduled compaction",
      actionDisabled: false,
      canCompact: true,
    });
    expect(state.description).toContain("meter stays unchanged");
  });

  test("typed deferred failure remains visible while retry action follows current eligibility", () => {
    const state = deriveContextCompactionState({
      ...IDLE_INPUT,
      sessionStatus: "running",
      requestResult: {
        kind: "failure",
        reason: "Scheduled compaction timed out. The agent continued this turn.",
        retryable: true,
      },
    });
    expect(state.kind).toBe("busy");
    expect(state.action).toBe("schedule");
    expect(state.actionLabel).toBe("Compact before the agent continues");
    expect(state.description).toContain("Scheduled compaction timed out");
    expect(state.description).toContain("agent continued");
  });

  test("error and interrupted sessions stay explanatory and non-mutating", () => {
    for (const sessionStatus of ["error", "interrupted"] as const) {
      const state = deriveContextCompactionState({ ...IDLE_INPUT, sessionStatus });
      expect(state.kind).toBe("unavailable");
      expect(state.canCompact).toBe(false);
      expect(state.actionDisabled).toBe(true);
    }
  });

  test("failure exposes a retry action and plain-language reason", () => {
    const state = deriveContextCompactionState({
      ...IDLE_INPUT,
      requestResult: { kind: "failure", reason: "Context compaction timed out. Try again.", retryable: true },
    });
    expect(state).toMatchObject({
      kind: "failure",
      actionLabel: "Try again",
      actionDisabled: false,
      canCompact: true,
      description: "Context compaction timed out. Try again.",
    });
  });

  test("makes quota, cooldown, and oversize outcomes truthful without offering a speculative retry", () => {
    for (const [requestResult, actionLabel] of [
      [{ kind: "quota_exhausted" }, "Billing limit reached"],
      [{ kind: "oversize" }, "Cannot compact safely yet"],
    ] as const)
      expect(deriveContextCompactionState({ ...IDLE_INPUT, requestResult })).toMatchObject({
        kind: "unavailable",
        actionLabel,
        actionDisabled: true,
      });
    const cooldown = deriveContextCompactionState({
      ...IDLE_INPUT,
      requestResult: { kind: "cooldown", retryAfterSeconds: 60 },
    });
    expect(cooldown).toMatchObject({
      kind: "failure",
      actionLabel: "Try again in 60s",
      actionDisabled: true,
      announcement: "Context compaction is temporarily unavailable. Try again in 60 seconds.",
    });
    expect(
      deriveContextCompactionState({
        ...IDLE_INPUT,
        requestResult: { kind: "cooldown_expired" },
      }),
    ).toMatchObject({
      kind: "eligible",
      actionLabel: "Compact now",
      actionDisabled: false,
      announcement: "Context compaction is available again.",
    });
  });

  test("a retryable outcome never exposes Try again when current eligibility is false", () => {
    const state = deriveContextCompactionState({
      ...IDLE_INPUT,
      eligible: false,
      requestResult: {
        kind: "failure",
        reason: "Scheduled compaction could not run.",
        retryable: true,
      },
    });
    expect(state).toMatchObject({
      kind: "insufficient",
      actionLabel: "Available after a few more messages",
      actionDisabled: true,
      canCompact: false,
    });
    expect(state.description).toContain("Scheduled compaction could not run");
  });

  test("terminal and non-retryable outcomes beat stale local failure state", () => {
    const retryableFailure = {
      kind: "failure",
      reason: "Context compaction timed out. Try again.",
      retryable: true,
    } as const;
    for (const sessionStatus of ["error", "interrupted", "archived"] as const) {
      expect(
        deriveContextCompactionState({ ...IDLE_INPUT, sessionStatus, requestResult: retryableFailure }),
      ).toMatchObject({
        kind: "unavailable",
        actionDisabled: true,
        canCompact: false,
      });
    }

    expect(
      deriveContextCompactionState({
        ...IDLE_INPUT,
        requestResult: {
          kind: "failure",
          reason: "This session can no longer be compacted.",
          retryable: false,
        },
      }),
    ).toMatchObject({
      kind: "unavailable",
      actionLabel: "Compaction unavailable",
      actionDisabled: true,
      canCompact: false,
    });
  });

  test("keeps response-before-SSE and publish-failed commits disabled until their boundary is observed", () => {
    const state = deriveContextCompactionState({
      ...IDLE_INPUT,
      awaitingBoundary: true,
      awaitingBoundaryPublishFailed: true,
    });
    expect(state).toMatchObject({
      kind: "reconciling",
      actionLabel: "Syncing compaction receipt…",
      actionDisabled: true,
      canCompact: false,
    });
    expect(state.description).toContain("live receipt delivery was delayed");

    const pending = {
      sessionId: "session-1",
      compactedThroughSeq: 4,
      publishFailed: true,
    };
    expect(hasObservedContextCompactionBoundary([message(5, "preserved")], pending)).toBe(false);
    expect(hasObservedContextCompactionBoundary([message(5, "preserved"), boundary(8, 4)], pending)).toBe(true);
    expect(
      awaitingBoundaryForCommittedCompaction(
        "session-1",
        { compacted: true, reason: "publish_failed", throughSeq: 4 },
        [message(5, "preserved")],
      ),
    ).toEqual(pending);
    expect(
      awaitingBoundaryForCommittedCompaction(
        "session-1",
        { compacted: true, reason: "publish_failed", throughSeq: 4 },
        [message(5, "preserved"), boundary(8, 4)],
      ),
    ).toBeNull();
  });
});

describe("context compaction eligibility", () => {
  test("matches the backend threshold and counts the preserved tail after a boundary", () => {
    const envelopes = [
      message(1, "old"),
      boundary(8, 2),
      message(3, "preserved 1"),
      message(4, "preserved 2"),
      message(5, "preserved 3"),
      message(6, "preserved 4"),
      message(9, "new 1"),
      message(10, "new 2"),
    ];

    expect(countCompactionEligibleMessages(envelopes)).toBe(6);
  });

  test("ignores blank messages and non-message envelopes", () => {
    expect(
      countCompactionEligibleMessages([
        message(1, " "),
        {
          ...message(2, "ignored"),
          content: { type: "thinking", text: "ignored" } as const,
        },
      ]),
    ).toBe(0);
  });
});

describe("describeContextCompactionFailure", () => {
  test("maps typed backend outcomes without exposing implementation prose", () => {
    expect(describeContextCompactionFailure("COMPACTION_TIMEOUT", "raw")).toBe(
      "Context compaction timed out. Try again.",
    );
    expect(describeContextCompactionFailure("COMPACTION_CLAIM_LOST", "raw")).toBe(
      "Another compaction request took priority. Try again.",
    );
    expect(describeContextCompactionFailure("SESSION_BUSY", "raw")).toBe(
      "This turn changed before compaction could start. Try again when it finishes.",
    );
    expect(describeContextCompactionFailure("UNKNOWN", "Safe fallback")).toBe("Safe fallback");
    expect(isContextCompactionFailureRetryable("COMPACTION_TIMEOUT")).toBe(true);
    expect(isContextCompactionFailureRetryable("SESSION_BUSY")).toBe(true);
    expect(isContextCompactionFailureRetryable("SESSION_NOT_COMPACTABLE")).toBe(false);
  });
});

describe("resolveDeferredCompactionTimeline", () => {
  const requestA = "2026-07-27T08:00:00.000001Z";
  const requestB = "2026-07-27T08:01:00.000001Z";

  test("keeps a hydrated request pending until the exact token has a typed outcome", () => {
    expect(
      resolveDeferredCompactionTimeline(
        [deferredError(10, requestA, "context_compaction_failed", "summary_timeout", true), message(11, "newer work")],
        requestB,
      ),
    ).toEqual({ pendingRequestId: requestB, requestResult: null });
  });

  test("correlates typed failure and expiry without matching backend prose", () => {
    const failure = resolveDeferredCompactionTimeline(
      [deferredError(10, requestA, "context_compaction_failed", "summary_timeout", true)],
      requestA,
    );
    expect(failure.pendingRequestId).toBeNull();
    expect(failure.requestResult).toEqual({
      kind: "failure",
      reason: "Scheduled compaction timed out. The agent continued this turn.",
      retryable: true,
    });

    const expired = resolveDeferredCompactionTimeline(
      [deferredError(12, requestA, "context_compaction_expired", "provider_changed", false)],
      null,
    );
    expect(expired.requestResult).toEqual({
      kind: "failure",
      reason: "Scheduled compaction expired because the provider changed. The turn did not continue.",
      retryable: true,
    });
  });

  test("a later request or success cannot be overridden by an older token outcome", () => {
    expect(
      resolveDeferredCompactionTimeline(
        [
          deferredBoundary(20, requestB),
          deferredError(19, requestA, "context_compaction_failed", "provider_failure", true),
        ],
        null,
      ),
    ).toEqual({ pendingRequestId: null, requestResult: null });

    expect(
      resolveDeferredCompactionTimeline(
        [deferredError(21, requestA, "context_compaction_failed", "provider_failure", true)],
        requestB,
      ),
    ).toEqual({ pendingRequestId: requestB, requestResult: null });
  });

  test("exposes the latest terminal sequence so hydration cannot resurrect a pre-outcome token", () => {
    expect(latestDeferredCompactionTerminalSeq([message(1, "hello")])).toBeNull();
    expect(
      latestDeferredCompactionTerminalSeq([
        deferredError(9, requestA, "context_compaction_failed", "summary_timeout", true),
        deferredBoundary(12, requestB),
      ]),
    ).toBe(12);
  });

  test("cancel acknowledgement clears only the exact observed token", () => {
    expect(compactRequestAfterConfirmedCancel(requestA, requestA)).toBeNull();
    expect(compactRequestAfterConfirmedCancel(requestB, requestA)).toBe(requestB);
    expect(compactRequestAfterConfirmedCancel(null, requestA)).toBeNull();
  });

  test("a confirmed cancel dismisses only the exact terminal request ids observed before its attempt", () => {
    const oldFailure = deferredError(10, requestA, "context_compaction_failed", "summary_timeout", true);
    const newerFailure = deferredError(12, requestB, "context_compaction_failed", "provider_failure", true);

    expect(resolveDeferredCompactionTimeline([oldFailure], null, [requestA])).toEqual({
      pendingRequestId: null,
      requestResult: null,
    });
    expect(resolveDeferredCompactionTimeline([oldFailure, newerFailure], null, [requestA]).requestResult).toMatchObject(
      {
        kind: "failure",
        reason: expect.stringContaining("recap provider"),
      },
    );
  });

  test("typed not-enough outcomes return to insufficient instead of offering a speculative retry", () => {
    const timeline = resolveDeferredCompactionTimeline(
      [deferredError(10, requestA, "context_compaction_failed", "not_enough_messages", true)],
      requestA,
    );
    expect(timeline.requestResult).toEqual({ kind: "noop", reason: "not_enough_messages" });
    expect(
      deriveContextCompactionState({
        ...IDLE_INPUT,
        eligible: false,
        requestResult: timeline.requestResult,
      }),
    ).toMatchObject({
      kind: "insufficient",
      actionLabel: "Available after a few more messages",
      actionDisabled: true,
      canCompact: false,
    });
  });

  test("a deferred oversize terminal remains non-retryable with truthful copy", () => {
    const timeline = resolveDeferredCompactionTimeline(
      [deferredError(10, requestA, "context_compaction_failed", "input_exceeds_summary_limit", true)],
      requestA,
    );

    expect(timeline.requestResult).toEqual({
      kind: "oversize",
    });
    expect(
      deriveContextCompactionState({
        ...IDLE_INPUT,
        requestResult: timeline.requestResult,
      }),
    ).toMatchObject({
      kind: "unavailable",
      actionLabel: "Cannot compact safely yet",
      actionDisabled: true,
      canCompact: false,
    });
  });

  test("rejects stale hydration generations and responses crossed by a terminal event", () => {
    const input = {
      expectedGeneration: 4,
      currentGeneration: 4,
      terminalSeqAtStart: 10,
      terminalSeqNow: 10,
      requestedSessionId: "session-1",
      responseSessionId: "session-1",
    };
    expect(shouldApplyCompactionHydration(input)).toBe(true);
    expect(shouldApplyCompactionHydration({ ...input, currentGeneration: 5 })).toBe(false);
    expect(shouldApplyCompactionHydration({ ...input, terminalSeqNow: 12 })).toBe(false);
    expect(shouldApplyCompactionHydration({ ...input, responseSessionId: "session-2" })).toBe(false);
  });
});

function message(seq: number, text: string) {
  return {
    seq,
    content: { type: "message", role: "user", text } as const,
  };
}

function boundary(seq: number, compactedThroughSeq: number) {
  return {
    seq,
    content: {
      type: "compact_boundary",
      summary: "recap",
      compactedThroughSeq,
      trigger: "manual",
    } as const,
  };
}

function deferredBoundary(seq: number, requestId: string) {
  return {
    seq,
    content: {
      type: "compact_boundary",
      summary: "deferred recap",
      compactedThroughSeq: seq - 2,
      trigger: "deferred",
      requestId,
    } as const,
  };
}

function deferredError(
  seq: number,
  requestId: string,
  code: "context_compaction_failed" | "context_compaction_expired",
  reason:
    | "not_enough_messages"
    | "summary_timeout"
    | "provider_failure"
    | "provider_changed"
    | "input_exceeds_summary_limit",
  turnContinued: boolean,
) {
  return {
    seq,
    content: {
      type: "error",
      message: "display-only prose",
      recoverable: true,
      code,
      requestId,
      reason,
      turnContinued,
    } as const,
  };
}
