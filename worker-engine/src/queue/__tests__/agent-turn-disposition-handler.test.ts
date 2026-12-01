import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { RouteUnavailableError } from "@/agent/model-capabilities/revalidate.ts";
import type { AgentTurnJobPayload } from "../agent-turn-contract.ts";
import {
  type AgentTurnDispositionHandlerDeps,
  createAgentTurnDispositionHandler,
} from "../agent-turn-disposition-handler.ts";
import { SandboxProviderReplayRefusedError } from "../sandbox-turn-checkout.ts";
import type { TurnDisposition } from "../turn-disposition.ts";
import { RetryableTurnFailureError } from "../turn-failure.ts";
import type { ClaimedQueueJob } from "../types.ts";

/**
 * The queue-side half of the turn-disposition contract, tested at its own seam.
 *
 * This focused file runs directly in CI so every durable action a disposition
 * performs is proved in the queue sweep. The mapping from disposition to its
 * ONE legal ACK / NACK / defer is the invariant that keeps a turn from being
 * acked while its session stays `queued` forever.
 */

const SESSION_ID = "00000000-0000-4000-8000-0000000000aa";
const TASK_ID = "00000000-0000-4000-8000-0000000000bb";
const MESSAGE_ID = "00000000-0000-4000-8000-0000000000cc";

interface Recorder {
  acked: string[];
  nacked: Array<{ id: string; delayMs?: number }>;
  deferred: string[];
  deferDelays: Array<number | undefined>;
  restoreQueued: Array<{ sessionId: string; taskId: string; jobId: string }>;
  finalDelivery: number;
  replayRefusals: number;
  logs: Array<{ level: string; message: string; fields?: Record<string, unknown> }>;
}

function harness(overrides: Partial<AgentTurnDispositionHandlerDeps> = {}) {
  const rec: Recorder = {
    acked: [],
    nacked: [],
    deferred: [],
    deferDelays: [],
    restoreQueued: [],
    finalDelivery: 0,
    replayRefusals: 0,
    logs: [],
  };
  const deps: AgentTurnDispositionHandlerDeps = {
    queue: {
      async ack(id) {
        rec.acked.push(id);
      },
      async nack(id, options) {
        rec.nacked.push({ id, delayMs: options?.delayMs });
      },
      async defer(id, _claimToken, options) {
        rec.deferred.push(id);
        rec.deferDelays.push(options?.delayMs);
      },
    },
    pollMs: 1,
    maxDeliveryAttempts: 3,
    isStopped: () => false,
    idleWaitSignal: () => new AbortController().signal,
    sleep: async () => undefined,
    log: {
      info: (message, fields) => rec.logs.push({ level: "info", message, fields }),
      warn: (message, fields) => rec.logs.push({ level: "warn", message, fields }),
      error: (message, fields) => rec.logs.push({ level: "error", message, fields }),
    },
    transitionQueued: async () => ({ flipped: true }),
    appendQueuedLifecycle: async () => undefined,
    syncQueuedTaskStatus: async () => undefined,
    settleContentionCancel: async () => undefined,
    settleContentionQueueFailure: async () => undefined,
    recordReplayRefusal: async () => {
      rec.replayRefusals += 1;
    },
    settleFinalDelivery: async () => {
      rec.finalDelivery += 1;
      return true;
    },
    restoreQueued: async (sessionId, taskId, jobId) => {
      rec.restoreQueued.push({ sessionId, taskId, jobId });
    },
    onProcessed: () => undefined,
    ...overrides,
  };
  return { rec, handle: createAgentTurnDispositionHandler(deps) };
}

function context(attempts = 0) {
  const payload: AgentTurnJobPayload = { sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID };
  const job: ClaimedQueueJob = {
    id: randomUUID(),
    run_id: SESSION_ID,
    session_key: `agent:${SESSION_ID}`,
    priority: "normal",
    payload: payload as unknown as Record<string, unknown>,
    created_at: new Date(),
    claim_token: randomUUID(),
    attempts,
  };
  return { job, payload, abortController: new AbortController() };
}

describe("agent turn disposition handler", () => {
  test("acks a settled turn and touches nothing else", async () => {
    const { rec, handle } = harness();
    const ctx = context();
    await handle({ kind: "settled" }, ctx);
    expect(rec.acked).toEqual([ctx.job.id]);
    expect(rec.nacked).toEqual([]);
    expect(rec.restoreQueued).toEqual([]);
  });

  test.each([
    "session_missing",
    "registry_refused",
  ] as const)("acks a %s turn and names the reason it wrote nothing", async (reason) => {
    const { rec, handle } = harness();
    const ctx = context();
    await handle({ kind: "no_durable_state", reason }, ctx);
    expect(rec.acked).toEqual([ctx.job.id]);
    expect(rec.nacked).toEqual([]);
    // The ack is legal only because nothing was owed. If this branch ever
    // restores or settles, it is writing state it just claimed not to own.
    expect(rec.restoreQueued).toEqual([]);
    const named = rec.logs.find((entry) => entry.fields?.reason === reason);
    expect(named?.message).toBe("agent turn owed no durable state");
    expect(named?.fields?.session_id).toBe(SESSION_ID);
  });

  test("restores a requeued turn to queued before nacking it", async () => {
    const { rec, handle } = harness();
    const ctx = context();
    await handle({ kind: "requeued", delayMs: 250 }, ctx);
    expect(rec.restoreQueued).toEqual([{ sessionId: SESSION_ID, taskId: TASK_ID, jobId: ctx.job.id }]);
    expect(rec.nacked).toEqual([{ id: ctx.job.id, delayMs: 250 }]);
    expect(rec.acked).toEqual([]);
  });

  test("requeues against the authoritative task when the payload task disagrees", async () => {
    const { rec, handle } = harness();
    const ctx = context();
    const authoritativeTaskId = "00000000-0000-4000-8000-0000000000dd";
    await handle({ kind: "requeued", authoritativeTaskId }, ctx);
    expect(rec.restoreQueued[0]?.taskId).toBe(authoritativeTaskId);
    expect(rec.nacked).toEqual([{ id: ctx.job.id, delayMs: 0 }]);
  });

  test("settles a replay-refused crash on its first delivery instead of retrying it", async () => {
    const { rec, handle } = harness();
    const ctx = context();
    await handle({ kind: "crashed", error: new SandboxProviderReplayRefusedError() }, ctx);
    expect(rec.replayRefusals).toBe(1);
    expect(rec.finalDelivery).toBe(1);
    expect(rec.acked).toEqual([ctx.job.id]);
    expect(rec.nacked).toEqual([]);
  });

  test("nacks a terminal crash whose durable settlement did not land", async () => {
    const { rec, handle } = harness({ settleFinalDelivery: async () => false });
    const ctx = context();
    await handle({ kind: "crashed", error: new SandboxProviderReplayRefusedError() }, ctx);
    // Settlement failed, so the job must come back rather than be acked away.
    expect(rec.nacked).toEqual([{ id: ctx.job.id, delayMs: 0 }]);
    expect(rec.acked).toEqual([]);
  });

  test("settles a pre-provider route refusal on its first delivery instead of retrying it", async () => {
    const { rec, handle } = harness();
    const ctx = context();
    const refusal = new RouteUnavailableError({
      outcome: "unavailable",
      reason: "mcp_tool_missing",
      routeId: "route-1",
      requested: { provider: "cursor", model: "cursor/claude-fable-5-high", effort: "high" },
    });

    await handle({ kind: "crashed", error: refusal }, ctx);

    // Two more deliveries would each re-acquire a sandbox and re-check the same
    // stored decision against the same closed contract, and the designer would
    // only then be told the turn "failed".
    expect(rec.finalDelivery).toBe(1);
    expect(rec.acked).toEqual([ctx.job.id]);
    expect(rec.nacked).toEqual([]);
    expect(rec.restoreQueued).toEqual([]);
    // `recordReplayRefusal` is offered every terminal crash — as it already is
    // for a deterministic restore cap — and the production recorder ignores
    // anything that is not a `SandboxProviderReplayRefusedError`
    // (agent-worker.ts#recordReplayRefusalBesideBridgeDiagnosis).
  });

  test("settles a crash that has exhausted its delivery attempts", async () => {
    const { rec, handle } = harness();
    const ctx = context(2); // delivery 3 of maxDeliveryAttempts 3
    await handle({ kind: "crashed", error: new Error("boom") }, ctx);
    expect(rec.finalDelivery).toBe(1);
    expect(rec.acked).toEqual([ctx.job.id]);
    expect(rec.restoreQueued).toEqual([]);
  });

  test("restores and nacks a retryable crash that still has deliveries left", async () => {
    const { rec, handle } = harness();
    const ctx = context();
    await handle({ kind: "crashed", error: new RetryableTurnFailureError("spawn_failure", new Error("flaky")) }, ctx);
    expect(rec.finalDelivery).toBe(0);
    expect(rec.restoreQueued).toEqual([{ sessionId: SESSION_ID, taskId: TASK_ID, jobId: ctx.job.id }]);
    expect(rec.nacked).toHaveLength(1);
    expect(rec.nacked[0]?.delayMs).toBeGreaterThan(0);
    expect(rec.acked).toEqual([]);
  });

  test("defers a task-drain turn back to the queue rather than settling it", async () => {
    const { rec, handle } = harness();
    const ctx = context();
    await handle({ kind: "deferred", mode: "task_drain" }, ctx);
    expect(rec.deferred).toEqual([ctx.job.id]);
    expect(rec.acked).toEqual([]);
    expect(rec.nacked).toEqual([]);
  });

  test("defers project-lock contention with delay and without a charged nack", async () => {
    const { rec, handle } = harness();
    const ctx = context(2);
    await handle({ kind: "deferred", mode: "project_lock", delayMs: 1_000 }, ctx);
    expect(rec.restoreQueued).toEqual([{ sessionId: SESSION_ID, taskId: TASK_ID, jobId: ctx.job.id }]);
    expect(rec.deferred).toEqual([ctx.job.id]);
    expect(rec.deferDelays).toEqual([1_000]);
    expect(rec.nacked).toEqual([]);
    expect(ctx.job.attempts).toBe(2);
  });

  test("a delivery waiting behind the chat's earlier turn only defers: uncharged, and no session status write", async () => {
    // The earlier turn may already be `running`; the waiting delivery never owned the chat.
    const { rec, handle } = harness();
    const ctx = context(2);
    await handle({ kind: "deferred", mode: "earlier_turn", delayMs: 1_000 }, ctx);
    expect(rec.restoreQueued).toEqual([]);
    expect(rec.deferred).toEqual([ctx.job.id]);
    expect(rec.deferDelays).toEqual([1_000]);
    expect(rec.nacked).toEqual([]);
    expect(rec.acked).toEqual([]);
    expect(ctx.job.attempts).toBe(2);
  });

  test("retries a transient project-lock defer failure without abandoning the claim", async () => {
    let deferAttempts = 0;
    let sleeps = 0;
    const { rec, handle } = harness({
      queue: {
        async ack() {},
        async nack() {},
        async defer(_id, _claimToken, options) {
          rec.deferDelays.push(options?.delayMs);
          deferAttempts += 1;
          if (deferAttempts === 1) throw new Error("transient Redis failure");
        },
      },
      sleep: async () => {
        sleeps += 1;
      },
    });
    const ctx = context();

    await handle({ kind: "deferred", mode: "project_lock", delayMs: 1_000 }, ctx);

    expect(deferAttempts).toBe(2);
    expect(rec.deferDelays).toEqual([1_000, 1_000]);
    expect(sleeps).toBe(1);
    expect(rec.logs).toContainEqual({
      level: "warn",
      message: "project-lock queue defer failed; retrying claimed job",
      fields: { job_id: ctx.job.id, error: "Error: transient Redis failure" },
    });
  });

  test("refuses an unknown disposition instead of silently acking it", async () => {
    const { rec, handle } = harness();
    const ctx = context();
    await expect(handle({ kind: "made_up" } as unknown as TurnDisposition, ctx)).rejects.toThrow();
    expect(rec.acked).toEqual([]);
    expect(rec.nacked).toEqual([]);
  });
});
