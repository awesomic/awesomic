import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createAgentInterruptRegistry } from "../../agent/interrupts.ts";
import { PROVIDER_SESSION_CORE_OPTION } from "../../agent/session.ts";
import { AGENT_PROVIDER_IDS } from "../../shared/types/events.ts";
import type { AgentWorkerDeps } from "../agent-worker.ts";
import { buildPostProviderWorkspaceReceipt } from "../post-provider-settlement.ts";
import type { QueueManager } from "../queue-manager.ts";
import {
  classicEngineUnitPool,
  initMsg,
  installAgentWorkerEnvBaseline,
  mockQuery,
  resultSuccess,
} from "./agent-worker-test-fixtures.ts";
import {
  agentWorkerArtifactsRoot,
  completedWorkspaceBridge,
  createAgentWorker,
  DEFERRED_TEST_DRAIN_TIMEOUT_MS,
  fakeBus,
  fakeQueue,
  fakeStore,
  installAgentWorkerTestHooks,
  MESSAGE_ID,
  PROJECT_ID,
  payloadJob,
  SESSION_ID,
  TASK_ID,
  waitFor,
} from "./agent-worker-test-kit.ts";

installAgentWorkerTestHooks();
installAgentWorkerEnvBaseline();

describe("createAgentWorker", () => {
  test("acks a job whose session row no longer exists without inventing terminal state", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let providerCalls = 0;
    s.store.getById = async () => null;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "must not resolve",
      queryFn: async function* () {
        providerCalls += 1;
        yield initMsg();
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(s.statusHistory).toEqual([]);
    expect(s.finalizeCalls).toEqual([]);
    expect(providerCalls).toBe(0);
    expect(q.acked).toHaveLength(1);
    expect(q.nacked).toHaveLength(0);
  });

  test("acks a turn the interrupt registry refuses for an already-committed task", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const interrupts = createAgentInterruptRegistry();
    const drain = interrupts.beginTaskDrain(TASK_ID, [SESSION_ID]);
    await drain.drained;
    drain.commit();
    let providerCalls = 0;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      interruptRegistry: interrupts,
      resolvePrompt: async () => "must not resolve",
      queryFn: async function* () {
        providerCalls += 1;
        yield initMsg();
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(s.statusHistory).toEqual([]);
    expect(s.finalizeCalls).toEqual([]);
    expect(providerCalls).toBe(0);
    expect(q.acked).toHaveLength(1);
    expect(q.nacked).toHaveLength(0);
  });

  test.each([
    { settlement: "settled" as const, terminalStatus: "idle" as const },
    { settlement: "settlement_failed" as const, terminalStatus: "error" as const },
    { settlement: "archived" as const, terminalStatus: null },
  ])("reconciles a stale in-flight session before acknowledging an already-$settlement settlement", async ({
    settlement,
    terminalStatus,
  }) => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let providerCalls = 0;
    s.session.status = "queued";
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      pool: classicEngineUnitPool(),
      loadSettlement: async () => ({
        state: settlement,
        replyMessageId: MESSAGE_ID,
        resumeAttempts: 0,
      }),
      claimSettlementResume: async () => ({ claim: "already_terminal", state: settlement }),
      resolvePrompt: async () => "must not resolve",
      queryFn: async function* () {
        providerCalls += 1;
        yield initMsg();
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    try {
      await waitFor(() => worker.processed >= 1, 2_000);
    } finally {
      await worker.stop({ drainTimeoutMs: DEFERRED_TEST_DRAIN_TIMEOUT_MS });
    }

    expect(providerCalls).toBe(0);
    expect(q.acked).toHaveLength(1);
    expect(q.nacked).toHaveLength(0);
    if (terminalStatus) {
      expect(s.statusHistory).toEqual([terminalStatus]);
      // The status commits in the same bundle as the lifecycle row that explains it.
      expect(s.finalizeCalls).toEqual([{ status: terminalStatus, opts: { providerObservation: undefined } }]);
      expect(s.messages.map((message) => message.content)).toEqual([{ type: "lifecycle", status: terminalStatus }]);
    } else {
      expect(s.statusHistory).toEqual([]);
      expect(s.finalizeCalls).toEqual([]);
    }
  });

  test("normal turns acquire only the project-tree fence, not the settlement recovery fence", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const lockKeys: string[] = [];
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      pool: { query: async () => ({ rows: [] }) } as never,
      loadSettlement: async () => null,
      runtimeTurnLockPool: {
        async connect() {
          return {
            async query(sql: string, params?: readonly unknown[]) {
              lockKeys.push(String(params?.[0] ?? ""));
              return sql.includes("pg_try_advisory_lock")
                ? { rows: [{ acquired: true }] }
                : { rows: [{ unlocked: true }] };
            },
            release() {},
          } as never;
        },
      },
      resolvePrompt: async () => "ordinary",
      queryFn: mockQuery([initMsg(), resultSuccess()]),
      pollMs: 5,
    });
    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2_000);
    await worker.stop();
    expect(lockKeys).toEqual([`runtime-turn:thin-project:${TASK_ID}`, `runtime-turn:thin-project:${TASK_ID}`]);
  });

  test("two concurrent settlement redeliveries resume once under the task fence", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const firstQueue = fakeQueue();
    const secondQueue = fakeQueue();
    const lockedKeys = new Set<string>();
    let terminal = false;
    let resumeCalls = 0;
    let providerCalls = 0;
    const runtimeTurnLockPool: NonNullable<AgentWorkerDeps["runtimeTurnLockPool"]> = {
      async connect() {
        const clientKeys = new Set<string>();
        return {
          async query(sql: string, params?: readonly unknown[]) {
            const key = String(params?.[0] ?? "");
            if (sql.includes("pg_try_advisory_lock")) {
              if (lockedKeys.has(key) && !clientKeys.has(key)) return { rows: [{ acquired: false }] };
              lockedKeys.add(key);
              clientKeys.add(key);
              return { rows: [{ acquired: true }] };
            }
            // The project key is a blocking acquire; no sibling holds it here.
            if (sql.includes("pg_advisory_lock(")) {
              lockedKeys.add(key);
              clientKeys.add(key);
              return { rows: [] };
            }
            if (sql.includes("pg_advisory_unlock")) {
              clientKeys.delete(key);
              return { rows: [{ unlocked: lockedKeys.delete(key) }] };
            }
            return { rows: [] };
          },
          release() {},
        } as never;
      },
    };
    const workerFor = (queue: ReturnType<typeof fakeQueue>) =>
      createAgentWorker({
        queue: queue.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        pool: { query: async () => ({ rows: [] }) } as never,
        loadSettlement: async () => ({
          state: terminal ? "settled" : "settlement_pending",
          replyMessageId: MESSAGE_ID,
          resumeAttempts: 0,
        }),
        runtimeTurnLockPool,
        runtimeTurnLockWaitMs: 2_000,
        runtimeTurnLockPollMs: 1,
        claimSettlementResume: async () =>
          terminal
            ? { claim: "already_terminal", state: "settled" }
            : { claim: "resume_settlement", replyMessageId: MESSAGE_ID, resumeAttempts: 1 },
        resolveSettlementChatContext: async () => null,
        resumeSettlement: async () => {
          resumeCalls += 1;
          await Bun.sleep(25);
          terminal = true;
          return { outcome: "settled" };
        },
        resolvePrompt: async () => "must not run",
        queryFn: async function* () {
          providerCalls += 1;
          yield initMsg();
        },
        pollMs: 5,
      });
    const first = workerFor(firstQueue);
    const second = workerFor(secondQueue);
    firstQueue.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    secondQueue.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    first.start();
    second.start();
    await waitFor(() => first.processed + second.processed >= 2, 2_000);
    await Promise.all([first.stop(), second.stop()]);
    expect(resumeCalls).toBe(1);
    expect(providerCalls).toBe(0);
  });

  test("settlement recovery requeues before projection when a sibling holds the project fence", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue({ requeueOnDefer: false });
    const attemptedKeys: string[] = [];
    let connectCalls = 0;
    let claimCalls = 0;
    let resumeCalls = 0;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      pool: {
        query: async (sql: string) =>
          sql.includes("SELECT project_id FROM tasks") ? { rows: [{ project_id: PROJECT_ID }] } : { rows: [] },
      } as never,
      loadSettlement: async () => ({
        state: "settlement_pending",
        replyMessageId: MESSAGE_ID,
        resumeAttempts: 0,
      }),
      runtimeTurnLockPool: {
        async connect() {
          connectCalls += 1;
          return {
            async query(sql: string, params?: readonly unknown[]) {
              const key = String(params?.[0] ?? "");
              if (sql.includes("pg_try_advisory_lock")) {
                attemptedKeys.push(key);
                return { rows: [{ acquired: true }] };
              }
              // The project key is a blocking acquire; its bounded wait ends in lock_timeout.
              if (sql.includes("pg_advisory_lock(")) {
                attemptedKeys.push(key);
                throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
              }
              return { rows: [{ unlocked: true }] };
            },
            release() {},
          } as never;
        },
      },
      claimSettlementResume: async () => {
        claimCalls += 1;
        return { claim: "resume_settlement", replyMessageId: MESSAGE_ID, resumeAttempts: 1 };
      },
      resumeSettlement: async () => {
        resumeCalls += 1;
        return { outcome: "settled" };
      },
      resolvePrompt: async () => "must not run",
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2_000);
    await worker.stop();

    expect(connectCalls).toBe(1);
    expect(attemptedKeys).toEqual([
      `runtime-turn:provider-auth:vercel-task:${TASK_ID}`,
      `runtime-turn:thin-project:${PROJECT_ID}`,
    ]);
    expect(claimCalls).toBe(0);
    expect(resumeCalls).toBe(0);
    expect(q.deferred).toEqual([expect.any(String)]);
    expect(q.deferDelays).toEqual([1_000]);
    expect(q.nacked).toEqual([]);
  });

  for (const classicProvider of ["cursor", "codex", "opencode"] as const) {
    test(`a classic ${classicProvider} turn requeues on the same project-tree lease`, async () => {
      const s = fakeStore(classicProvider);
      const b = fakeBus();
      const q = fakeQueue({ requeueOnDefer: false });
      const attemptedKeys: string[] = [];
      const runtimeTurnLockPool: NonNullable<AgentWorkerDeps["runtimeTurnLockPool"]> = {
        async connect() {
          return {
            async query(sql: string, params?: readonly unknown[]) {
              if (sql.includes("pg_try_advisory_lock")) {
                attemptedKeys.push(String(params?.[0] ?? ""));
                return { rows: [{ acquired: false }] };
              }
              return { rows: [{ unlocked: true }] };
            },
            release() {},
          } as never;
        },
      };
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        useVercelSandbox: false,
        runtimeTurnLockPool,
        pool: {
          query: async (sql: string) =>
            sql.includes("FROM tasks")
              ? {
                  rows: [
                    {
                      sandbox_name: null,
                      use_sandbox: false,
                      team_id: null,
                      created_by: null,
                      project_id: PROJECT_ID,
                      workspace_model_enabled: false,
                      is_test: false,
                    },
                  ],
                }
              : { rows: [] },
        } as never,
        resolvePrompt: async () => "must not run — the shared project fence is held",
        pollMs: 5,
      });

      q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
      worker.start();
      await waitFor(() => worker.processed >= 1, 2_000);
      await worker.stop();

      expect(attemptedKeys).toEqual([`runtime-turn:thin-project:${PROJECT_ID}`]);
      expect(q.deferred).toEqual([expect.any(String)]);
      expect(q.deferDelays).toEqual([1_000]);
      expect(q.nacked).toEqual([]);
      expect(s.messages.some((env) => env.role === "assistant")).toBe(false);
    });
  }

  test("a failed settlement resume requeues with a backoff grown from its counted attempt", async () => {
    // Production 2026-10: zero-delay requeues turned one failing resume into ~3.5M log events.
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      pool: classicEngineUnitPool(),
      loadSettlement: async () => ({
        state: "settlement_pending",
        replyMessageId: MESSAGE_ID,
        resumeAttempts: 2,
      }),
      claimSettlementResume: async () => ({
        claim: "resume_settlement",
        replyMessageId: MESSAGE_ID,
        resumeAttempts: 3,
      }),
      resolveSettlementChatContext: async () => join(agentWorkerArtifactsRoot(), "chat-context"),
      resumeSettlement: async () => {
        throw new Error("sandbox acquire failed");
      },
      resolvePrompt: async () => "must not run",
      queryFn: async function* () {
        yield initMsg();
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2_000);
    await worker.stop();

    expect(q.nackDelays).toEqual([20_000]);
  });

  test("a required recovery pull requeues when its project chat context cannot be resolved", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let resumeCalls = 0;
    let providerCalls = 0;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      pool: classicEngineUnitPool(),
      loadSettlement: async () => ({
        state: "settlement_pending",
        replyMessageId: MESSAGE_ID,
        resumeAttempts: 0,
      }),
      claimSettlementResume: async () => ({
        claim: "resume_settlement",
        replyMessageId: MESSAGE_ID,
        resumeAttempts: 1,
      }),
      resolveSettlementChatContext: async () => {
        throw new Error("chat context lookup unavailable");
      },
      resumeSettlement: async () => {
        resumeCalls += 1;
        return { outcome: "settled" };
      },
      resolvePrompt: async () => "must not run",
      queryFn: async function* () {
        providerCalls += 1;
        yield initMsg();
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2_000);
    await worker.stop();

    expect(resumeCalls).toBe(0);
    expect(providerCalls).toBe(0);
    expect(q.acked).toHaveLength(0);
    expect(q.nacked).toHaveLength(1);
  });

  test("recovery skips context lookup after the pull is already durable", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let contextLookups = 0;
    let resumeCalls = 0;
    const receipt = buildPostProviderWorkspaceReceipt({
      pullRequired: true,
      pull: completedWorkspaceBridge(),
      nullPullStatus: "failed",
      syncMode: "successful",
      touchedFiles: [{ path: ".env", deleted: false }],
      projectFilesStatus: "pending",
      projectFiles: null,
    });
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      pool: classicEngineUnitPool(),
      loadSettlement: async () => ({
        state: "settlement_pending",
        replyMessageId: MESSAGE_ID,
        resumeAttempts: 0,
      }),
      claimSettlementResume: async () => ({
        claim: "resume_settlement",
        replyMessageId: MESSAGE_ID,
        resumeAttempts: 1,
        receipt,
      }),
      resolveSettlementChatContext: async () => {
        contextLookups += 1;
        throw new Error("must not resolve after pull");
      },
      resumeSettlement: async () => {
        resumeCalls += 1;
        return { outcome: "settled" };
      },
      resolvePrompt: async () => "must not run",
      queryFn: async function* () {
        yield initMsg();
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2_000);
    await worker.stop();

    expect(contextLookups).toBe(0);
    expect(resumeCalls).toBe(1);
    expect(q.acked).toHaveLength(1);
    expect(q.nacked).toHaveLength(0);
  });

  test.each(
    AGENT_PROVIDER_IDS.flatMap((provider) => (["classic", "thin"] as const).map((core) => ({ provider, core }))),
  )("$provider/$core resumes a replied turn's save without re-running the provider", async ({ provider, core }) => {
    const s = fakeStore(provider);
    s.session.provider_options[PROVIDER_SESSION_CORE_OPTION] = core;
    const b = fakeBus();
    const q = fakeQueue();
    let resumeCalls = 0;
    let providerCalls = 0;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      pool: { query: async () => ({ rows: [] }) } as never,
      useVercelSandbox: core === "thin",
      loadSettlement: async () => ({
        state: "settlement_pending",
        replyMessageId: MESSAGE_ID,
        resumeAttempts: 0,
      }),
      claimSettlementResume: async () => ({
        claim: "resume_settlement",
        replyMessageId: MESSAGE_ID,
        resumeAttempts: 1,
      }),
      resolveSettlementChatContext: async () => null,
      resumeSettlement: async () => {
        resumeCalls += 1;
        return { outcome: "settled" };
      },
      providerRegistry: {
        select: (id) => ({
          id,
          run: () => {
            providerCalls += 1;
            throw new Error("settlement recovery must not run a provider");
          },
        }),
      },
      resolvePrompt: async () => "must not run",
      pollMs: 5,
    });

    const job = payloadJob({
      sessionId: SESSION_ID,
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
      requestedProvider: provider,
    });
    q.manager.enqueue(job);
    worker.start();
    await waitFor(() => worker.processed >= 1, 2_000);
    await worker.stop();

    expect(resumeCalls).toBe(1);
    expect(providerCalls).toBe(0);
    expect(q.acked).toEqual([job.id]);
    expect(q.nacked).toHaveLength(0);
  });

  test("a durable settlement requeues without provider or sync when its fence is unavailable", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let claims = 0;
    let providerCalls = 0;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      pool: { query: async () => ({ rows: [] }) } as never,
      loadSettlement: async () => ({
        state: "settlement_pending",
        replyMessageId: MESSAGE_ID,
        resumeAttempts: 0,
      }),
      runtimeTurnLockPool: undefined,
      claimSettlementResume: async () => {
        claims += 1;
        return { claim: "resume_settlement", replyMessageId: MESSAGE_ID, resumeAttempts: 1 };
      },
      resolvePrompt: async () => "must not run",
      queryFn: async function* () {
        providerCalls += 1;
        yield initMsg();
      },
      pollMs: 5,
    });
    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => q.nacked.length >= 1, 2_000);
    await worker.stop();
    expect({ claims, providerCalls }).toEqual({ claims: 0, providerCalls: 0 });
  });

  test("retries, never acknowledges, a terminal settlement redelivery whose bundle cannot be saved", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue({ requeueOnNack: true });
    let providerCalls = 0;
    let settleAttempts = 0;
    const settleTerminalBundle = s.store.settleTerminalBundle?.bind(s.store);
    if (!settleTerminalBundle) throw new Error("Atomic terminal settlement is unavailable");
    s.session.status = "queued";
    s.store.settleTerminalBundle = async (input) => {
      settleAttempts += 1;
      if (settleAttempts === 1) throw new Error("terminal lifecycle store unavailable");
      return settleTerminalBundle(input);
    };
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      pool: classicEngineUnitPool(),
      loadSettlement: async () => ({
        state: "settlement_failed",
        replyMessageId: MESSAGE_ID,
        resumeAttempts: 0,
      }),
      claimSettlementResume: async () => ({ claim: "already_terminal", state: "settlement_failed" }),
      turnFailureStore: {
        async recordFailure() {
          return true;
        },
        async loadEvidence() {
          return {
            triggerMessageExists: true,
            hasFailureMarker: false,
            failedAttemptIndex: null,
            failureClass: null,
            hasTranscriptSideEffects: false,
            hasTokenUsage: false,
          };
        },
      },
      resolvePrompt: async () => "must not resolve",
      queryFn: async function* () {
        providerCalls += 1;
        yield initMsg();
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    try {
      await waitFor(() => q.nacked.length === 1 && q.acked.length === 1, 2_000);
    } finally {
      await worker.stop({ drainTimeoutMs: DEFERRED_TEST_DRAIN_TIMEOUT_MS });
    }

    expect(providerCalls).toBe(0);
    expect(settleAttempts).toBe(2);
    // The failed attempt saved no terminal status (`queued` is the retry handing the job back);
    // the retry saved the status and its explanation together.
    expect(s.statusHistory).toEqual(["queued", "error"]);
    expect(s.messages.map((message) => message.content)).toEqual([{ type: "lifecycle", status: "error" }]);
  });

  test("requeues exhausted settlement recovery until permanent retirement succeeds without provider authority", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue({ requeueOnNack: true });
    let providerCalls = 0;
    let retirementAttempts = 0;
    const settlementStates: string[] = [];
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      pool: {
        async query(sql: string, params?: unknown[]) {
          if (sql.includes("UPDATE agent_turn_settlements")) {
            settlementStates.push(String((params ?? [])[2]));
            return { rowCount: 1, rows: [] };
          }
          return { rowCount: 1, rows: [] };
        },
      } as never,
      loadSettlement: async () => ({
        state: "settlement_pending",
        replyMessageId: MESSAGE_ID,
        resumeAttempts: 0,
      }),
      claimSettlementResume: async () => ({ claim: "attempts_exhausted" }),
      retireExhaustedSettlement: async () => {
        retirementAttempts += 1;
        if (retirementAttempts === 1) throw new Error("permanent destroy indeterminate");
        settlementStates.push("settlement_failed");
        return { outcome: "settlement_failed" };
      },
      resolvePrompt: async () => "must not resolve",
      queryFn: async function* () {
        providerCalls += 1;
        yield initMsg();
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    try {
      await waitFor(() => q.nacked.length === 1 && q.acked.length === 1, 2_000);
    } finally {
      await worker.stop({ drainTimeoutMs: DEFERRED_TEST_DRAIN_TIMEOUT_MS });
    }

    expect(providerCalls).toBe(0);
    expect(retirementAttempts).toBe(2);
    expect(settlementStates).toEqual(["settlement_failed"]);
    expect(q.nacked).toHaveLength(1);
  });

  test("does not claim turn settlement for a mismatched task and terminalizes the authoritative task", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let settlementClaims = 0;
    s.session.status = "queued";
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      pool: classicEngineUnitPool(),
      // A settlement row exists, so only the session/task mismatch guard keeps the claim from running.
      loadSettlement: async () => ({
        state: "settlement_failed",
        replyMessageId: MESSAGE_ID,
        resumeAttempts: 0,
      }),
      claimSettlementResume: async () => {
        settlementClaims += 1;
        return { claim: "already_terminal" as const, state: "settlement_failed" as const };
      },
      resolvePrompt: async () => "must not resolve",
      queryFn: async function* () {
        yield initMsg();
      },
      pollMs: 5,
    });

    q.manager.enqueue(
      payloadJob({
        sessionId: SESSION_ID,
        taskId: "00000000-0000-4000-8000-000000000012",
        messageId: MESSAGE_ID,
      }),
    );
    worker.start();
    try {
      await waitFor(() => worker.processed >= 1, 2_000);
    } finally {
      await worker.stop({ drainTimeoutMs: DEFERRED_TEST_DRAIN_TIMEOUT_MS });
    }

    expect(settlementClaims).toBe(0);
    expect(s.statusHistory).toEqual(["error"]);
    expect(s.finalizeCalls).toEqual([{ status: "error", opts: { providerObservation: undefined } }]);
    expect(q.acked).toHaveLength(1);
  });

  test("nacks a session/task mismatch when the authoritative terminal write fails", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let providerCalls = 0;
    s.store.settleTerminalBundle = async (input) => {
      expect(input.taskId).toBe(TASK_ID);
      throw new Error("terminal store unavailable");
    };
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "must not resolve",
      queryFn: async function* () {
        providerCalls += 1;
        yield initMsg();
      },
      pollMs: 5,
    });

    q.manager.enqueue(
      payloadJob({
        sessionId: SESSION_ID,
        taskId: "00000000-0000-4000-8000-000000000012",
        messageId: MESSAGE_ID,
      }),
    );
    worker.start();
    try {
      await waitFor(() => q.nacked.length === 1, 2_000);
      await waitFor(() => worker.processed >= 1, 2_000);
    } finally {
      await worker.stop({ drainTimeoutMs: DEFERRED_TEST_DRAIN_TIMEOUT_MS });
    }

    expect(providerCalls).toBe(0);
    expect(q.acked).toHaveLength(0);
  });
});
