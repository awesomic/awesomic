import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import {
  derivePushTerminalTransitionKey,
  finalizePushTerminalTransition,
  finalizeSessionAndTask,
  isStopAcceptedForLiveTurn,
  stopSeqFromOptions,
} from "../session-finalize.ts";

interface FakeQueryCall {
  sql: string;
  params: unknown[];
}

interface FinalizeState {
  sessionStatus: string;
  taskStatus: string;
  providerObservedAt: Date | null;
  providerOperationalFailureKind: string | null;
  /** The claim nonce the session currently carries, as `provider_options` would hold it. */
  claimNonce: string | null;
}

function makePool(state: FinalizeState): { pool: PgPool; calls: FakeQueryCall[]; state: FinalizeState } {
  const calls: FakeQueryCall[] = [];
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      // The post-commit chat activity catch-up (migration 322) is not part of
      // the finalize statement these tests pin.
      if (sql.includes("catch_up_task_last_activity_at")) return { rows: [], rowCount: 1 };
      calls.push({ sql, params: params ?? [] });
      const nextSessionStatus = params?.[1] as string;
      const onlyIfInFlight = params?.[3] === true;
      const nextTaskStatus = params?.[4] as string | null;
      const hasProviderObservation = params?.[5] === true;
      const failureKind = params?.[6] as string | null;
      const startFenceArmed = params?.[9] === true;
      const fenceNonce = params?.[11] as string | null;
      const claimFenceArmed = params?.[14] === true;
      const claimStatuses = params?.[15] as string[] | undefined;
      const claimNonce = params?.[16] as string | null;
      const sessionUpdated =
        (!onlyIfInFlight || state.sessionStatus === "queued" || state.sessionStatus === "running") &&
        (!startFenceArmed || state.claimNonce === fenceNonce) &&
        (!claimFenceArmed ||
          (claimStatuses?.includes(state.sessionStatus) === true && state.claimNonce === claimNonce));
      if (sessionUpdated) {
        state.sessionStatus = nextSessionStatus;
        if (hasProviderObservation) {
          state.providerObservedAt = new Date();
          state.providerOperationalFailureKind = failureKind;
        }
        if (nextTaskStatus !== null && state.taskStatus !== nextTaskStatus) {
          state.taskStatus = nextTaskStatus;
        }
      }
      return {
        rows: [{ session_updated: sessionUpdated }],
        rowCount: 1,
      };
    },
  } as unknown as PgPool;
  return { pool, calls, state };
}

describe("finalizeSessionAndTask", () => {
  test("a turn-end flip carries the session time onto the chat after commit", async () => {
    const sqls: string[] = [];
    const pool = {
      query: async (sql: string) => {
        sqls.push(sql);
        return { rows: [{ session_updated: true }], rowCount: 1 };
      },
    } as unknown as PgPool;

    await finalizeSessionAndTask(pool, { sessionId: "sess-1", taskId: "task-1", status: "idle" });

    expect(sqls).toHaveLength(2);
    expect(sqls[1]).toContain("catch_up_task_last_activity_at");
  });

  test("onlyIfInFlight skips an already-settled session and leaves the task guarded by the CTE", async () => {
    const { pool, calls } = makePool({
      sessionStatus: "idle",
      taskStatus: "running",
      providerObservedAt: null,
      providerOperationalFailureKind: null,
      claimNonce: null,
    });

    const result = await finalizeSessionAndTask(pool, {
      sessionId: "sess-idle",
      taskId: "task-idle",
      status: "idle",
      onlyIfInFlight: true,
    });

    expect(result).toEqual({ flipped: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("status IN ('queued', 'running')");
    expect(calls[0]?.sql).toContain("EXISTS (SELECT 1 FROM sess)");
    // Trailing pair is the archival task settlement: unarmed for a non-archived
    // status, and the in-flight status it would replace.
    expect(calls[0]?.params).toEqual([
      "sess-idle",
      "idle",
      "task-idle",
      true,
      "completed",
      false,
      null,
      null,
      "running",
      // Turn-start fence: unarmed here, with the claim-nonce and Stop-count keys it reads.
      false,
      "studio_turn_claim_nonce",
      null,
      "studio_stop_generation",
      0,
      // Settle claim fence: unarmed here, with the status list and the claim it compares.
      false,
      [],
      null,
    ]);
  });

  test("onlyIfInFlight finalizes an in-flight session and maps the task status atomically", async () => {
    const { pool, calls } = makePool({
      sessionStatus: "running",
      taskStatus: "running",
      providerObservedAt: null,
      providerOperationalFailureKind: null,
      claimNonce: null,
    });

    const result = await finalizeSessionAndTask(pool, {
      sessionId: "sess-running",
      taskId: "task-running",
      status: "error",
      onlyIfInFlight: true,
      providerObservation: { failureKind: "transport" },
    });

    expect(result).toEqual({ flipped: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("UPDATE agent_sessions");
    expect(calls[0]?.sql).toContain("AND task_id = $3");
    expect(calls[0]?.sql).toContain("UPDATE tasks");
    expect(calls[0]?.sql).toContain("provider_observed_at");
    expect(calls[0]?.sql).toContain("provider_operational_failure_kind");
    expect(calls[0]?.params).toEqual([
      "sess-running",
      "error",
      "task-running",
      true,
      "failed",
      true,
      "transport",
      null,
      "running",
      // Turn-start fence: unarmed here, with the claim-nonce and Stop-count keys it reads.
      false,
      "studio_turn_claim_nonce",
      null,
      "studio_stop_generation",
      0,
      // Settle claim fence: unarmed here, with the status list and the claim it compares.
      false,
      [],
      null,
    ]);
  });

  test("an explicit healthy observation clears an older failure while absence preserves it", async () => {
    const { pool, calls } = makePool({
      sessionStatus: "running",
      taskStatus: "running",
      providerObservedAt: new Date("2026-07-27T00:00:00Z"),
      providerOperationalFailureKind: "runtime",
      claimNonce: null,
    });

    await finalizeSessionAndTask(pool, {
      sessionId: "sess-running",
      taskId: "task-running",
      status: "idle",
    });

    await finalizeSessionAndTask(pool, {
      sessionId: "sess-running",
      taskId: "task-running",
      status: "idle",
      providerObservation: { failureKind: null },
    });
    expect(calls[0]?.params.slice(5, 7)).toEqual([false, null]);
    expect(calls[1]?.params.slice(5, 7)).toEqual([true, null]);
  });

  test("a claim fence skips a turn a newer claim took over, and settles the worker's own claim", async () => {
    const mine = makePool({
      sessionStatus: "queued",
      taskStatus: "running",
      providerObservedAt: null,
      providerOperationalFailureKind: null,
      claimNonce: "claim-1",
    });
    const won = await finalizeSessionAndTask(mine.pool, {
      sessionId: "sess-1",
      taskId: "task-1",
      status: "interrupted",
      claimFence: { statuses: ["queued", "running", "awaiting_user"], claimNonce: "claim-1" },
    });
    expect(won).toEqual({ flipped: true });
    expect(mine.state.sessionStatus).toBe("interrupted");

    // The same call, after a new message re-claimed the session: the worker that picked the
    // turn up must not end the turn that replaced it.
    const superseded = makePool({
      sessionStatus: "queued",
      taskStatus: "running",
      providerObservedAt: null,
      providerOperationalFailureKind: null,
      claimNonce: "claim-2",
    });
    const lost = await finalizeSessionAndTask(superseded.pool, {
      sessionId: "sess-2",
      taskId: "task-2",
      status: "interrupted",
      claimFence: { statuses: ["queued", "running", "awaiting_user"], claimNonce: "claim-1" },
    });
    expect(lost).toEqual({ flipped: false });
    expect(superseded.state.sessionStatus).toBe("queued");

    // And after the turn was settled by another path: the status is no longer unsettled.
    const settled = makePool({
      sessionStatus: "interrupted",
      taskStatus: "running",
      providerObservedAt: null,
      providerOperationalFailureKind: null,
      claimNonce: "claim-1",
    });
    const already = await finalizeSessionAndTask(settled.pool, {
      sessionId: "sess-3",
      taskId: "task-3",
      status: "interrupted",
      claimFence: { statuses: ["queued", "running", "awaiting_user"], claimNonce: "claim-1" },
    });
    expect(already).toEqual({ flipped: false });
    expect(settled.state.sessionStatus).toBe("interrupted");

    // The fence is a compare-and-set on the session, never a read-then-write.
    expect(superseded.calls[0]?.sql).toContain("status = ANY($16::text[])");
    expect(superseded.calls[0]?.sql).toContain("IS NOT DISTINCT FROM $17::text");
  });
});

describe("finalizePushTerminalTransition", () => {
  test.each([
    ["needs_input", "error", "failed"],
    ["failed", "error", "failed"],
    ["finished", "idle", "completed"],
  ] as const)("atomically maps %s and returns the persisted sequence identity", async (outcome, status, taskStatus) => {
    const calls: FakeQueryCall[] = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return {
          rows: [
            {
              task_id: "task-a",
              transition_seq: "7",
              settlement_activity_at: "2026-08-19T12:34:56.789Z",
            },
          ],
          rowCount: 1,
        };
      },
    } as unknown as PgPool;
    const result = await finalizePushTerminalTransition(pool, {
      sessionId: "session-a",
      taskId: "task-a",
      outcome,
      providerObservation: { failureKind: null },
    });
    expect(result).toEqual({
      flipped: true,
      taskId: "task-a",
      sessionId: "session-a",
      outcome,
      sequence: 7n,
      transitionKey: derivePushTerminalTransitionKey("session-a", 7n, outcome),
      settlementActivityAt: new Date("2026-08-19T12:34:56.789Z"),
    });
    expect(calls[0]?.sql).toContain("status IN ('queued', 'running')");
    expect(calls[0]?.sql).toContain("push_terminal_transition_seq = push_terminal_transition_seq + 1");
    expect(calls[0]?.sql).toContain("date_trunc('milliseconds', updated_at) AS settlement_activity_at");
    const sql = calls[0]?.sql ?? "";
    expect(sql.indexOf("UPDATE agent_sessions")).toBeLessThan(sql.indexOf("UPDATE tasks"));
    expect(calls[0]?.params).toEqual(["session-a", "task-a", status, taskStatus, true, null, null]);
  });

  test("returns a duplicate loser without deriving a fresh identity", async () => {
    const pool = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as PgPool;
    await expect(
      finalizePushTerminalTransition(pool, { sessionId: "session-a", taskId: "task-a", outcome: "failed" }),
    ).resolves.toEqual({ flipped: false });
  });

  test("derivation is deterministic, domain-separated by outcome and sequence, opaque, and unpadded", () => {
    const first = derivePushTerminalTransitionKey("raw-session-id", 1n, "finished");
    expect(first).toBe(derivePushTerminalTransitionKey("raw-session-id", 1n, "finished"));
    expect(first).not.toBe(derivePushTerminalTransitionKey("raw-session-id", 2n, "finished"));
    expect(first).not.toBe(derivePushTerminalTransitionKey("raw-session-id", 1n, "failed"));
    expect(first).not.toContain("raw-session-id");
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe("isStopAcceptedForLiveTurn", () => {
  test("a queued or running turn that started at or before the press is stopping", () => {
    expect(isStopAcceptedForLiveTurn({ status: "running", stopSeq: 12, latestTurnStartSeq: 9 })).toBe(true);
    expect(isStopAcceptedForLiveTurn({ status: "queued", stopSeq: 12, latestTurnStartSeq: 12 })).toBe(true);
  });

  test("a turn that started or resumed after the press is not", () => {
    expect(isStopAcceptedForLiveTurn({ status: "running", stopSeq: 12, latestTurnStartSeq: 13 })).toBe(false);
  });

  test("no recorded press or no turn start reads not stopping", () => {
    expect(isStopAcceptedForLiveTurn({ status: "running", stopSeq: null, latestTurnStartSeq: 9 })).toBe(false);
    expect(isStopAcceptedForLiveTurn({ status: "running", stopSeq: 12, latestTurnStartSeq: null })).toBe(false);
  });

  test("only queued and running admit a press", () => {
    for (const status of ["compacting", "awaiting_user", "idle", "error", "interrupted", "archived"] as const) {
      expect(isStopAcceptedForLiveTurn({ status, stopSeq: 12, latestTurnStartSeq: 9 })).toBe(false);
    }
  });
});

describe("stopSeqFromOptions", () => {
  test("reads a recorded seq, including 0 for a session with no messages yet", () => {
    expect(stopSeqFromOptions({ studio_stop_seq: 41 })).toBe(41);
    expect(stopSeqFromOptions({ studio_stop_seq: 0 })).toBe(0);
  });

  test("anything else is no press", () => {
    expect(stopSeqFromOptions({})).toBeNull();
    expect(stopSeqFromOptions({ studio_stop_seq: "41" })).toBeNull();
    expect(stopSeqFromOptions({ studio_stop_seq: -1 })).toBeNull();
  });
});
