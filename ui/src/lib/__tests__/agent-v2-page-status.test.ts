import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, AgentEventPayload } from "../../api/agent-session";
import { resolveAgentSessionDisplayState } from "../agent-session-display-state";
import {
  COMPOSER_QUEUED_LABEL,
  COMPOSER_RUNNING_LABEL,
  hasSettledLifecycleAfterLatestUser,
  isAgentPromptExecutionDisabled,
  nextOptimisticTurnStartedAtMs,
  resolveComposerRunningLabel,
  resolveComposerRunningStartedAtMs,
  shouldClearOptimisticTurnStatus,
  shouldShowComposerRunningStatus,
  trackTurnSubmission,
} from "../agent-v2-page-status";

function envelope(seq: number, content: AgentEventPayload, createdAt: string, id = `event-${seq}`): AgentEventEnvelope {
  return {
    id,
    sessionId: "session-1",
    seq,
    role: content.type === "message" ? content.role : "system",
    messageType: content.type,
    content,
    parentId: null,
    subagentId: null,
    createdAt,
  };
}

describe("isAgentPromptExecutionDisabled", () => {
  const openComposer = {
    isComposerDisabled: false,
    conversationExecutionDisabled: false,
    canEditTask: true,
    planRequired: false,
  };

  test("a Free member's plan requirement disables the chat composer", () => {
    expect(isAgentPromptExecutionDisabled(openComposer)).toBe(false);
    expect(isAgentPromptExecutionDisabled({ ...openComposer, planRequired: true })).toBe(true);
  });

  test("still honors the existing base disabled inputs", () => {
    expect(isAgentPromptExecutionDisabled({ ...openComposer, isComposerDisabled: true })).toBe(true);
    expect(isAgentPromptExecutionDisabled({ ...openComposer, conversationExecutionDisabled: true })).toBe(true);
    expect(isAgentPromptExecutionDisabled({ ...openComposer, canEditTask: false })).toBe(true);
  });
});

describe("shouldShowComposerRunningStatus", () => {
  test("keeps Generating visible while the turn is queued or running", () => {
    expect(
      shouldShowComposerRunningStatus({
        isTurnActive: true,
        runningStartedAtMs: 1_000,
      }),
    ).toBe(true);
  });

  test("never shows without an active turn and valid start time", () => {
    expect(
      shouldShowComposerRunningStatus({
        isTurnActive: false,
        runningStartedAtMs: 1_000,
      }),
    ).toBe(false);
    expect(
      shouldShowComposerRunningStatus({
        isTurnActive: true,
        runningStartedAtMs: null,
      }),
    ).toBe(false);
  });
});

describe("follow-up submission status", () => {
  test("starts before the request and clears only the matching failed submission", async () => {
    const changes: Array<[number, boolean]> = [];
    let release!: () => void;
    const request = trackTurnSubmission(
      1_500,
      (startedAtMs, active) => changes.push([startedAtMs, active]),
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    expect(changes).toEqual([[1_500, true]]);
    release();
    await request;
    expect(nextOptimisticTurnStartedAtMs(2_000, 1_500, false)).toBe(2_000);
    expect(nextOptimisticTurnStartedAtMs(1_500, 1_500, false)).toBeNull();
  });

  test("clears the optimistic status when the request fails", async () => {
    const changes: Array<[number, boolean]> = [];
    await expect(
      trackTurnSubmission(
        1_500,
        (startedAtMs, active) => changes.push([startedAtMs, active]),
        () => Promise.reject(new Error("send failed")),
      ),
    ).rejects.toThrow("send failed");
    expect(changes).toEqual([
      [1_500, true],
      [1_500, false],
    ]);
  });

  test("clears the optimistic status when no task can accept the message", async () => {
    const changes: Array<[number, boolean]> = [];
    await expect(
      trackTurnSubmission(
        1_500,
        (startedAtMs, active) => changes.push([startedAtMs, active]),
        () => Promise.resolve(null),
      ),
    ).rejects.toThrow("No task is available");
    expect(changes.at(-1)).toEqual([1_500, false]);
  });

  test("clears after a queued-running-idle replay settles before React renders", () => {
    const replay = [
      envelope(1, { type: "message", role: "user", text: "Fast turn" }, "2026-07-28T10:35:00.000Z", "turn-1"),
      envelope(2, { type: "lifecycle", status: "queued" }, "2026-07-28T10:35:00.010Z"),
      envelope(3, { type: "lifecycle", status: "running" }, "2026-07-28T10:35:00.020Z"),
      envelope(4, { type: "lifecycle", status: "idle" }, "2026-07-28T10:35:00.030Z"),
    ];

    expect(hasSettledLifecycleAfterLatestUser(replay)).toBe(true);
    expect(
      shouldClearOptimisticTurnStatus(
        1_500,
        1_500,
        {
          isAgentTurnBusy: false,
        },
        true,
      ),
    ).toBe(true);
  });

  test("does not let the previous turn's idle state clear a new follow-up", () => {
    expect(
      shouldClearOptimisticTurnStatus(
        1_500,
        1_000,
        {
          isAgentTurnBusy: false,
        },
        true,
      ),
    ).toBe(false);
  });
});

describe("resolveComposerRunningStartedAtMs", () => {
  test("starts Generating at the local user-send clock instead of VM running", () => {
    const envelopes = [
      envelope(1, { type: "message", role: "user", text: "Build it" }, "2026-07-28T10:35:00.000Z", "turn-1"),
      envelope(2, { type: "lifecycle", status: "running" }, "2026-07-28T10:36:00.000Z"),
    ];

    expect(resolveComposerRunningStartedAtMs(envelopes, new Map([["turn-1", { sentAtMs: 1_500 }]]))).toBe(1_500);
  });

  test("uses the persisted user message time after refetch", () => {
    const envelopes = [
      envelope(1, { type: "message", role: "user", text: "Build it" }, "2026-07-28T10:35:00.000Z", "turn-1"),
      envelope(2, { type: "lifecycle", status: "running" }, "2026-07-28T10:36:00.000Z"),
    ];

    expect(resolveComposerRunningStartedAtMs(envelopes, new Map())).toBe(Date.parse("2026-07-28T10:35:00.000Z"));
  });
});

describe("resolveComposerRunningLabel", () => {
  test("says the turn is waiting while it is queued behind another chat", () => {
    // The project-wide turn lease serializes chats in one project, so a queued
    // turn has not started. Claiming "Generating" here is what users report as
    // a stuck generation.
    expect(resolveComposerRunningLabel("queued")).toBe(COMPOSER_QUEUED_LABEL);
  });

  test("says the turn is generating only once the agent is running", () => {
    expect(resolveComposerRunningLabel("running")).toBe(COMPOSER_RUNNING_LABEL);
  });

  test("keeps the running label for an optimistic send with no lifecycle yet", () => {
    // Nothing has reported a queue position, so the timer must not invent one.
    expect(resolveComposerRunningLabel(null)).toBe(COMPOSER_RUNNING_LABEL);
    expect(resolveComposerRunningLabel(undefined)).toBe(COMPOSER_RUNNING_LABEL);
  });

  test("agrees with the badge the same screen renders for a queued turn", () => {
    // Two indicators, one screen: this is the contradiction the fix removes.
    const badge = resolveAgentSessionDisplayState({
      fallbackStatus: null,
      sessionStatus: "queued",
      initialStatus: null,
    });
    expect(badge.isAgentTurnBusy).toBe(true);
    expect(badge.label).toBe("Waiting to start");
    expect(resolveComposerRunningLabel(badge.status)).toBe(COMPOSER_QUEUED_LABEL);
  });
});
