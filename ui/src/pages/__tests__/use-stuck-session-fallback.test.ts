import { describe, expect, test } from "bun:test";
import {
  decideFallbackStatus,
  isBusyStatus,
  isCurrentStuckSessionReconciliation,
  isTerminalStatus,
  resolveScopedFallbackStatus,
  shouldPollStuckSession,
} from "../use-stuck-session-fallback";

describe("isBusyStatus / isTerminalStatus", () => {
  test("busy includes the durable manual-compaction claim so reconciliation keeps polling", () => {
    expect(isBusyStatus("queued")).toBe(true);
    expect(isBusyStatus("running")).toBe(true);
    expect(isBusyStatus("compacting")).toBe(true);
    expect(isBusyStatus("idle")).toBe(false);
    expect(isBusyStatus("awaiting_user")).toBe(false);
    expect(isBusyStatus(null)).toBe(false);
  });

  test("terminal = idle|error|interrupted|archived", () => {
    for (const s of ["idle", "error", "interrupted", "archived"] as const) {
      expect(isTerminalStatus(s)).toBe(true);
    }
    expect(isTerminalStatus("running")).toBe(false);
    expect(isTerminalStatus("queued")).toBe(false);
    expect(isTerminalStatus("awaiting_user")).toBe(false);
    expect(isTerminalStatus(null)).toBe(false);
  });
});

describe("decideFallbackStatus", () => {
  const now = 100_000;

  test("stuck open: DB idle + no live activity → derive idle", () => {
    expect(
      decideFallbackStatus({ dbStatus: "idle", stopRequested: false, lastLiveActivityAt: 0, now, requireStale: true }),
    ).toBe("idle");
  });

  test("reads the DB terminal status verbatim (error/interrupted), not a coerced idle", () => {
    expect(
      decideFallbackStatus({ dbStatus: "error", stopRequested: false, lastLiveActivityAt: 0, now, requireStale: true }),
    ).toBe("error");
    expect(
      decideFallbackStatus({
        dbStatus: "interrupted",
        stopRequested: false,
        lastLiveActivityAt: 0,
        now,
        requireStale: true,
      }),
    ).toBe("interrupted");
  });

  test("fresh live turn: recent SSE activity blocks a lagging terminal poll", () => {
    expect(
      decideFallbackStatus({
        dbStatus: "idle",
        stopRequested: false,
        lastLiveActivityAt: now - 1_000,
        now,
        requireStale: true,
      }),
    ).toBeNull();
  });

  test("live turn still running in DB: never overrides even when SSE quiet", () => {
    expect(
      decideFallbackStatus({
        dbStatus: "running",
        stopRequested: false,
        lastLiveActivityAt: 0,
        now,
        requireStale: true,
      }),
    ).toBeNull();
    expect(
      decideFallbackStatus({
        dbStatus: "queued",
        stopRequested: false,
        lastLiveActivityAt: 0,
        now,
        requireStale: true,
      }),
    ).toBeNull();
  });

  test("a quiet turn that already took a Stop reads paused while its files save", () => {
    expect(
      decideFallbackStatus({
        dbStatus: "running",
        stopRequested: true,
        lastLiveActivityAt: 0,
        now,
        requireStale: true,
      }),
    ).toBe("interrupted");
    expect(
      decideFallbackStatus({ dbStatus: "queued", stopRequested: true, lastLiveActivityAt: 0, now, requireStale: true }),
    ).toBe("interrupted");
    // A Stop never rewrites a status it does not end.
    for (const dbStatus of ["compacting", "awaiting_user", "idle", "error"] as const) {
      expect(
        decideFallbackStatus({ dbStatus, stopRequested: true, lastLiveActivityAt: 0, now, requireStale: true }),
      ).toBe(dbStatus === "idle" || dbStatus === "error" ? dbStatus : null);
    }
    // Still bound by the freshness rule like every other poll.
    expect(
      decideFallbackStatus({
        dbStatus: "running",
        stopRequested: true,
        lastLiveActivityAt: now - 1_000,
        now,
        requireStale: true,
      }),
    ).toBeNull();
  });

  test("explicit refresh (Stop): terminal DB overrides regardless of SSE freshness", () => {
    expect(
      decideFallbackStatus({
        dbStatus: "interrupted",
        stopRequested: false,
        lastLiveActivityAt: now,
        now,
        requireStale: false,
      }),
    ).toBe("interrupted");
  });

  test("null DB status never overrides", () => {
    expect(
      decideFallbackStatus({ dbStatus: null, stopRequested: false, lastLiveActivityAt: 0, now, requireStale: false }),
    ).toBeNull();
  });
});

describe("shouldPollStuckSession", () => {
  test("a terminal fallback stops interval polling even while SSE still projects compacting", () => {
    expect(
      shouldPollStuckSession({
        isReplayComplete: true,
        sessionStatus: "compacting",
        fallbackStatus: null,
      }),
    ).toBe(true);
    expect(
      shouldPollStuckSession({
        isReplayComplete: true,
        sessionStatus: "compacting",
        fallbackStatus: "idle",
      }),
    ).toBe(false);
  });

  test("a newer live lifecycle invalidates terminal fallback even when provider status stays busy", () => {
    const storedFallback = {
      taskId: "task-a",
      sessionId: "session-a",
      liveStatusRevision: 0,
      status: "idle",
    } as const;

    expect(
      resolveScopedFallbackStatus(storedFallback, {
        taskId: "task-a",
        sessionId: "session-a",
        liveStatusRevision: 0,
      }),
    ).toBe("idle");
    const fallbackStatus = resolveScopedFallbackStatus(storedFallback, {
      taskId: "task-a",
      sessionId: "session-a",
      liveStatusRevision: 1,
    });
    expect(fallbackStatus).toBeNull();
    expect(
      shouldPollStuckSession({
        isReplayComplete: true,
        sessionStatus: "running",
        fallbackStatus,
      }),
    ).toBe(true);
    expect(
      isCurrentStuckSessionReconciliation({
        expectedTaskId: "task-a",
        expectedSessionId: "session-a",
        expectedStateGeneration: 7,
        expectedLiveStatusRevision: 0,
        responseSessionId: "session-a",
        currentTaskId: "task-a",
        currentSessionId: "session-a",
        currentStateGeneration: 7,
        currentLiveStatusRevision: 1,
      }),
    ).toBe(false);
  });
});

describe("isCurrentStuckSessionReconciliation", () => {
  const CURRENT = {
    expectedTaskId: "task-a",
    expectedSessionId: "session-a",
    expectedStateGeneration: 7,
    expectedLiveStatusRevision: 3,
    responseSessionId: "session-a",
    currentTaskId: "task-a",
    currentSessionId: "session-a",
    currentStateGeneration: 7,
    currentLiveStatusRevision: 3,
  } as const;

  test("accepts only the same task, provider epoch, response epoch, and task-state generation", () => {
    expect(isCurrentStuckSessionReconciliation(CURRENT)).toBe(true);
    expect(isCurrentStuckSessionReconciliation({ ...CURRENT, currentSessionId: "session-b" })).toBe(false);
    expect(isCurrentStuckSessionReconciliation({ ...CURRENT, responseSessionId: "session-b" })).toBe(false);
    expect(isCurrentStuckSessionReconciliation({ ...CURRENT, currentTaskId: "task-b" })).toBe(false);
    expect(isCurrentStuckSessionReconciliation({ ...CURRENT, currentStateGeneration: 8 })).toBe(false);
    expect(isCurrentStuckSessionReconciliation({ ...CURRENT, currentLiveStatusRevision: 4 })).toBe(false);
  });
});
