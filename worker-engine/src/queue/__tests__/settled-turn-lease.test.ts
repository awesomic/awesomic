/**
 * `settleFinalDelivery` at its own import boundary: it ends the turn's
 * `deferred` sandbox only after a durable settlement of a turn that provably
 * owes no save. The real final-delivery settlement runs against a fake store.
 */

import { describe, expect, test } from "bun:test";
import type { AgentSessionStore } from "@/agent/session.ts";
import { type SettledTurnLeaseDeps, settleFinalDelivery } from "../settled-turn-lease.ts";
import type { QueueJob } from "../types.ts";

const job: QueueJob = {
  id: "job-1",
  run_id: "s-1",
  session_key: "agent:s-1",
  priority: "normal",
  payload: { sessionId: "s-1", taskId: "t-1", messageId: "m-1" },
  created_at: new Date(),
};

function harness(settleTerminalBundle: AgentSessionStore["settleTerminalBundle"], owed = false) {
  const finishes: unknown[][] = [];
  const owedReads: unknown[] = [];
  const deps: SettledTurnLeaseDeps & { context: Parameters<typeof settleFinalDelivery>[0]["context"] } = {
    context: {
      owner: "worker",
      store: { settleTerminalBundle } as AgentSessionStore,
      log: { warn: () => undefined, error: () => undefined },
      recordActivation: null,
    },
    log: { info: () => undefined, error: () => undefined },
    leaseManager: {
      finishDeferredSettlement: async (...args) => {
        finishes.push(args);
        return "destroyed";
      },
    },
    settlementOwed: async (turn) => {
      owedReads.push(turn);
      return owed;
    },
  };
  return { deps, finishes, owedReads };
}

const durableReceipt = (async () => ({
  durable: true,
  ownsTerminalSettlement: false,
  messages: [],
  pushTransition: { flipped: false },
  effectiveTerminalStatus: null,
  turnOutcomeRecorded: false,
})) as unknown as AgentSessionStore["settleTerminalBundle"];

describe("settleFinalDelivery", () => {
  test("a durable final delivery retires only the sandbox this exact turn left deferred", async () => {
    const { deps, finishes } = harness(durableReceipt);

    const result = await settleFinalDelivery(deps, job, { kind: "delivery_crash", error: new Error("boom") });

    expect(result.ackSafe).toBe(true);
    expect(finishes).toHaveLength(1);
    expect(finishes[0]?.[0]).toEqual({ sessionId: "s-1", taskId: "t-1", turnId: "m-1" });
    expect(finishes[0]?.[2]).toEqual({ permanent: true });
  });

  test("a final delivery that is not durable leaves the sandbox to the redelivery that owns it", async () => {
    const { deps, finishes, owedReads } = harness(async () => {
      throw new Error("database unavailable");
    });

    const result = await settleFinalDelivery(deps, job, { kind: "delivery_crash", error: new Error("boom") });

    // Not durable: the job is handed back, and that redelivery still owns the lease.
    expect(result.ackSafe).toBe(false);
    expect(owedReads).toEqual([]);
    expect(finishes).toEqual([]);
  });

  test("a turn that still owes its save keeps its sandbox", async () => {
    const { deps, finishes } = harness(durableReceipt, true);

    const result = await settleFinalDelivery(deps, job, { kind: "delivery_crash", error: new Error("boom") });

    expect(result.ackSafe).toBe(true);
    expect(finishes).toEqual([]);
  });
});
