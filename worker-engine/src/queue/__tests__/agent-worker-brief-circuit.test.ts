/**
 * #4707: while Studio's Claude account keeps refusing for billing, a Talent brief turn ends before
 * the provider, with its own cause, so the brief offers its form at once instead of waiting for a
 * refusal Studio already expects. With the circuit closed the turn runs as before.
 */

import { describe, expect, test } from "bun:test";
import type { RunAgentTurnResult } from "../../agent/loop.ts";
import type { PgPool } from "../../db/pool.ts";
import type { QueueManager } from "../queue-manager.ts";
import {
  createAgentWorker,
  DEFERRED_TEST_DRAIN_TIMEOUT_MS,
  fakeBus,
  fakeQueue,
  fakeStore,
  installAgentWorkerTestHooks,
  MESSAGE_ID,
  payloadJob,
  SESSION_ID,
  TASK_ID,
  waitFor,
} from "./agent-worker-test-kit.ts";

installAgentWorkerTestHooks();

/** A pool that answers the circuit's read with `refusals` billing refusals, a minute apart, and nothing else. */
function circuitPool(refusals: number): PgPool {
  const query = async (sql: string) => {
    if (sql.includes("cause_code") && sql.includes("message_type = 'error'")) {
      return {
        rows: Array.from({ length: refusals }, (_, index) => ({ created_at: new Date(Date.now() - index * 60_000) })),
        rowCount: refusals,
      };
    }
    return { rows: [], rowCount: 0 };
  };
  return { query } as unknown as PgPool;
}

async function briefTurn(refusals: number) {
  const s = fakeStore();
  s.session.purpose = "human_briefing";
  const q = fakeQueue();
  let providerRuns = 0;
  const worker = createAgentWorker({
    queue: q.manager as unknown as QueueManager,
    store: s.store,
    bus: fakeBus().bus,
    pool: circuitPool(refusals),
    resolvePrompt: async () => "Brief a designer for my landing page",
    runAgentTurn: () => {
      providerRuns += 1;
      return {
        events: (async function* () {})(),
        done: Promise.resolve({
          providerSessionId: null,
          sdkSessionId: null,
          error: null,
          usage: null,
          budgetPaused: false,
          settlement: {
            productOutcome: "completed",
            safetyGuardOutcome: "clear",
            providerOperational: { observed: true, runStarted: true, failureKind: null },
          },
          touchedFiles: [],
          turnContextTokens: null,
        }),
      } satisfies RunAgentTurnResult;
    },
    pollMs: 5,
  });
  q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
  worker.start();
  try {
    // The closed circuit runs the whole turn (runtime, settlement), which is slower than 2 s on a busy machine.
    await waitFor(() => worker.processed >= 1 || q.nacked.length >= 1, 15_000);
  } finally {
    await worker.stop({ drainTimeoutMs: DEFERRED_TEST_DRAIN_TIMEOUT_MS });
  }
  const causes = s.messages.flatMap((message) =>
    message.message_type === "error" ? [(message.content as { cause_code?: string }).cause_code ?? null] : [],
  );
  return { providerRuns, causes, status: s.session.status };
}

describe("a Talent brief turn while the provider circuit is open", () => {
  test("ends before the provider, in error, with the circuit's own cause", async () => {
    expect(await briefTurn(3)).toEqual({
      providerRuns: 0,
      causes: ["studio_provider_circuit_open"],
      status: "error",
    });
  }, 20_000);

  test("runs as before while the circuit is closed", async () => {
    const result = await briefTurn(2);
    expect(result.providerRuns).toBe(1);
    expect(result.causes).not.toContain("studio_provider_circuit_open");
  }, 20_000);
});
