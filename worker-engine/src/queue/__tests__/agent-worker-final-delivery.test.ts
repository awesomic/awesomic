/**
 * Phase 1 agent-worker — covers the dequeue / runOne / ack lifecycle with
 * fakes for QueueManager + AgentSessionStore + ChatEventBus + SDK queryFn.
 *
 * Locks:
 *   * runs an agent-turn job: flips status running → idle, persists envelopes
 *     to the store, publishes them on the bus, captures provider_session_id.
 *   * filters foreign jobs (payload.kind !== AGENT_TURN_JOB_TYPE) — nack
 *     so the v1 consumer can pick them up.
 *   * marks status `error` when the SDK throws mid-stream.
 *   * `enqueueAgentTurn` writes a QueueJob with the right tag.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { createAgentInterruptRegistry } from "../../agent/interrupts.ts";
import { ProviderSubscriptionTurnError } from "../../agent/provider-auth/errors.ts";
import type { AgentProvider, ProviderRunResult } from "../../agent/providers/provider.ts";
import type { AgentSessionStore } from "../../agent/session.ts";
import { ProviderSubscriptionErrorCode } from "../../integrations/provider-subscription-contract.ts";
import type { AgentSessionStatus } from "../../shared/types/events.ts";
import { FINAL_ATTEMPT_ERROR_MESSAGE, isTerminalLifecycleEnvelope } from "../agent-worker.ts";
import type { QueueManager } from "../queue-manager.ts";
import { diagnoseWorkspaceRestore, PersistentWorkspaceRestoreIncompleteError } from "../workspace-restore-diagnosis.ts";
import {
  initMsg,
  installAgentWorkerEnvBaseline,
  mockQuery,
  personalCodexSelection,
  resultSuccess,
  withHostRuntime,
} from "./agent-worker-test-fixtures.ts";
import {
  agentWorkerArtifactsRoot,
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
installAgentWorkerEnvBaseline();

describe("createAgentWorker", () => {
  test("a failed production-style turn skips reply settlement and terminates instead of requeueing forever", async () => {
    await withHostRuntime(async () => {
      const s = fakeStore("codex");
      const b = fakeBus();
      const q = fakeQueue();
      const selection = personalCodexSelection();
      let providerCalls = 0;
      let materializeCalls = 0;
      let finalizeCalls = 0;
      let replyCommitCalls = 0;
      const rawProviderMarker = "raw-provider-spawn-failure-marker";
      const provider: AgentProvider = {
        id: "codex",
        run(): ProviderRunResult {
          providerCalls += 1;
          throw new Error(rawProviderMarker);
        },
      };
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        pool: {
          async query() {
            return { rows: [] };
          },
        } as never,
        commitTurnProviderReply: async () => {
          replyCommitCalls += 1;
        },
        resolvePrompt: async () => "make a bounded file change",
        providerRegistry: { select: () => provider },
        providerAuthRuntime: {
          async resolveSelection() {
            return { selection, resetProviderContinuity: false };
          },
          async materialize() {
            materializeCalls += 1;
            return {
              source: "user_subscription",
              providerAuth: {
                source: "user_subscription",
                provider: "codex",
                providerEnv: {},
                redactionValues: [],
              },
              prepared: { accountId: selection.account_id_snapshot },
              credentialLease: {
                authHome: join(agentWorkerArtifactsRoot(), "fake-personal-codex-auth"),
                scrubProviderTranscripts: async () => undefined,
              },
              lockLease: null,
              killSwitchTimer: null,
              runtimeKind: "host",
              runtimeServerId: null,
              pendingOutcomeCode: null,
            } as never;
          },
          async finalize() {
            finalizeCalls += 1;
            return {};
          },
        } as never,
        hostPersonalAuthSingleWorkerAttested: true,
        pollMs: 5,
      });

      const job = payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID });
      try {
        q.manager.enqueue(job);
        worker.start();
        await waitFor(() => worker.processed >= 1, 2_000);
        await worker.stop();

        expect(providerCalls).toBe(1);
        expect(materializeCalls).toBe(1);
        expect(finalizeCalls).toBe(1);
        expect(replyCommitCalls).toBe(0);
        expect(q.acked).toEqual([job.id]);
        expect(q.nacked).toEqual([]);
        expect(s.session.status).toBe("error");
        expect(s.messages.filter((message) => message.message_type === "error")).toHaveLength(1);
        expect(s.messages.find((message) => message.message_type === "error")?.content).toMatchObject({
          type: "error",
          message: "Personal provider turn failed.",
        });
        expect(
          s.messages.filter(
            (message) =>
              isTerminalLifecycleEnvelope(message) &&
              message.content.type === "lifecycle" &&
              message.content.status === "error",
          ),
        ).toHaveLength(1);
        expect(JSON.stringify(s.messages)).not.toContain(rawProviderMarker);
      } finally {
        await worker.stop();
      }
    });
  });

  test("cancellation wins after durable contention defer and a terminal queued entry never ghost-runs", async () => {
    await withHostRuntime(async () => {
      const s = fakeStore("codex");
      const b = fakeBus();
      const q = fakeQueue({
        requeueOnDefer: false,
        onDefer: () => {
          s.session.status = "interrupted";
          s.statusHistory.push("interrupted");
        },
      });
      const selection = personalCodexSelection();
      let materializeCalls = 0;
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        resolvePrompt: async () => "make a bounded file change",
        providerAuthRuntime: {
          async resolveSelection() {
            return { selection, resetProviderContinuity: false };
          },
          async materialize() {
            materializeCalls++;
            throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.AccountInUse);
          },
        } as never,
        hostPersonalAuthSingleWorkerAttested: true,
        pollMs: 5,
      });

      const job = payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID });
      q.manager.enqueue(job);
      worker.start();
      await waitFor(() => worker.processed >= 1, 2_000);
      await worker.stop();

      expect(q.deferred).toEqual([]);
      expect(q.acked).toEqual([job.id]);
      expect(s.session.status).toBe("interrupted");
      expect(
        s.messages.some((message) => message.content.type === "lifecycle" && message.content.status === "queued"),
      ).toBe(false);
      expect(materializeCalls).toBe(1);

      const terminalQueue = fakeQueue();
      const terminalWorker = createAgentWorker({
        queue: terminalQueue.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        resolvePrompt: async () => "must not execute",
        providerAuthRuntime: {
          async resolveSelection() {
            throw new Error("terminal queued entry resolved provider auth");
          },
        } as never,
        pollMs: 5,
      });
      const terminalJob = payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID });
      terminalJob.deferral = {
        reason: "personal_codex_account_in_use",
        first_deferred_at: new Date(),
        not_before: new Date(),
        count: 1,
        prepared: false,
      };
      terminalQueue.manager.enqueue(terminalJob);
      terminalWorker.start();
      await waitFor(() => terminalWorker.processed >= 1, 2_000);
      await terminalWorker.stop();
      expect(terminalQueue.acked).toEqual([terminalJob.id]);
      expect(materializeCalls).toBe(1);
    });
  });

  test("Stop remains registered through queued lifecycle settlement and removes the prepared claim", async () => {
    await withHostRuntime(async () => {
      const s = fakeStore("codex");
      const b = fakeBus();
      const interrupts = createAgentInterruptRegistry();
      const q = fakeQueue({ requeueOnDefer: false, failDiscardCount: 1 });
      const selection = personalCodexSelection();
      const appendTerminalMessages = s.store.appendTerminalMessages.bind(s.store);
      let stopAccepted = false;
      s.store.appendTerminalMessages = async (turnId, messages) => {
        const persisted = await appendTerminalMessages(turnId, messages);
        if (messages.some((message) => message.content.type === "lifecycle" && message.content.status === "queued")) {
          stopAccepted = interrupts.interrupt(SESSION_ID);
        }
        return persisted;
      };
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        interruptRegistry: interrupts,
        resolvePrompt: async () => "make a bounded file change",
        providerAuthRuntime: {
          async resolveSelection() {
            return { selection, resetProviderContinuity: false };
          },
          async materialize() {
            throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.AccountInUse);
          },
        } as never,
        hostPersonalAuthSingleWorkerAttested: true,
        pollMs: 5,
      });

      const job = payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID });
      q.manager.enqueue(job);
      worker.start();
      await waitFor(() => worker.processed >= 1, 2_000);
      await worker.stop();

      expect(stopAccepted).toBe(true);
      expect(q.nacked).toEqual([]);
      expect(q.deferred).toEqual([]);
      expect(q.discardAttempts).toEqual([job.id, job.id]);
      expect(q.acked).toEqual([job.id]);
      expect(s.session.status).toBe("interrupted");
      expect(s.messages.at(-1)?.content).toMatchObject({ type: "lifecycle", status: "interrupted" });
      expect(s.session.failure_count).toBe(0);
      expect(s.session.turn_count).toBe(0);
    });
  });

  test("Stop during immediate release-reclaim overlap aborts both session owners", async () => {
    await withHostRuntime(async () => {
      const s = fakeStore("codex");
      const b = fakeBus();
      const interrupts = createAgentInterruptRegistry();
      const reclaimed = new AbortController();
      let stopAccepted = false;
      const q = fakeQueue({
        requeueOnDefer: false,
        onRelease: () => {
          interrupts.registerTaskTurn(TASK_ID, SESSION_ID, reclaimed, Promise.resolve());
          stopAccepted = interrupts.interrupt(SESSION_ID);
        },
      });
      const selection = personalCodexSelection();
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        interruptRegistry: interrupts,
        resolvePrompt: async () => "make a bounded file change",
        providerAuthRuntime: {
          async resolveSelection() {
            return { selection, resetProviderContinuity: false };
          },
          async materialize() {
            throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.AccountInUse);
          },
        } as never,
        hostPersonalAuthSingleWorkerAttested: true,
        pollMs: 1,
      });

      q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
      worker.start();
      await waitFor(() => worker.processed >= 1, 2_000);
      await worker.stop();

      expect(stopAccepted).toBe(true);
      expect(reclaimed.signal.aborted).toBe(true);
      expect(s.session.status).toBe("interrupted");
      expect(q.nacked).toEqual([]);
      expect(s.session.failure_count).toBe(0);
      expect(s.session.turn_count).toBe(0);
    });
  });

  test("typed defer settlement recovers without nack or delivery-attempt budget", async () => {
    await withHostRuntime(async () => {
      const s = fakeStore("codex");
      const b = fakeBus();
      const q = fakeQueue({ requeueOnDefer: false, failPrepareCount: 2, failCommitCount: 2 });
      const selection = personalCodexSelection();
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        resolvePrompt: async () => "make a bounded file change",
        providerAuthRuntime: {
          async resolveSelection() {
            return { selection, resetProviderContinuity: false };
          },
          async materialize() {
            throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.AccountInUse);
          },
        } as never,
        hostPersonalAuthSingleWorkerAttested: true,
        pollMs: 1,
      });

      const job = payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID });
      q.manager.enqueue(job);
      worker.start();
      await waitFor(() => q.deferred.length === 1, 2_000);
      await worker.stop();

      expect(q.deferAttempts).toHaveLength(3);
      expect(q.commitAttempts).toHaveLength(3);
      expect(q.nacked).toEqual([]);
      expect(job.attempts).toBeUndefined();
      expect(job.deferral?.first_deferred_at).toBeInstanceOf(Date);
      expect(s.session.failure_count).toBe(0);
      expect(s.session.turn_count).toBe(0);
    });
  });

  test("deterministic typed defer preparation failure terminates without nack or turn budget", async () => {
    await withHostRuntime(async () => {
      const s = fakeStore("codex");
      const b = fakeBus();
      const q = fakeQueue({ failPrepareCount: 99 });
      const selection = personalCodexSelection();
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        resolvePrompt: async () => "make a bounded file change",
        providerAuthRuntime: {
          async resolveSelection() {
            return { selection, resetProviderContinuity: false };
          },
          async materialize() {
            throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.AccountInUse);
          },
        } as never,
        hostPersonalAuthSingleWorkerAttested: true,
        pollMs: 1,
      });

      const job = payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID });
      q.manager.enqueue(job);
      worker.start();
      await waitFor(() => worker.processed >= 1, 2_000);
      await worker.stop();

      expect(q.deferAttempts).toHaveLength(3);
      expect(q.nacked).toEqual([]);
      expect(q.acked).toEqual([job.id]);
      expect(s.session.status).toBe("error");
      expect(s.session.failure_count).toBe(0);
      expect(s.session.turn_count).toBe(0);
      expect(s.messages.at(-1)?.content).toMatchObject({
        type: "lifecycle",
        status: "error",
        error_code: ProviderSubscriptionErrorCode.AccountInUse,
      });
    });
  });

  test("user cancellation bounds Redis defer preparation failures without charging contention as a failure", async () => {
    await withHostRuntime(async () => {
      const s = fakeStore("codex");
      const b = fakeBus();
      const interrupts = createAgentInterruptRegistry();
      const q = fakeQueue({
        failPrepareCount: 99,
        onPrepareAttempt: () => {
          interrupts.interrupt(SESSION_ID);
        },
      });
      const selection = personalCodexSelection();
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        interruptRegistry: interrupts,
        resolvePrompt: async () => "make a bounded file change",
        providerAuthRuntime: {
          async resolveSelection() {
            return { selection, resetProviderContinuity: false };
          },
          async materialize() {
            throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.AccountInUse);
          },
        } as never,
        hostPersonalAuthSingleWorkerAttested: true,
        pollMs: 5,
      });

      const job = payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID });
      q.manager.enqueue(job);
      worker.start();
      await waitFor(() => worker.processed >= 1, 2_000);
      await worker.stop();

      expect(q.deferAttempts).toEqual([job.id]);
      expect(q.deferred).toEqual([]);
      expect(q.nacked).toEqual([]);
      expect(q.acked).toEqual([job.id]);
      expect(s.session.status).toBe("interrupted");
      expect(s.session.failure_count).toBe(0);
      expect(s.session.turn_count).toBe(0);
    });
  });

  test("a zero-event provider failure receives one fresh task-history block", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let contextLoads = 0;
    let providerPrompt = "";
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "continue after the provider outage",
      loadTaskConversationContext: async ({ currentPrompt }) => {
        contextLoads++;
        return [
          "<untrusted_task_history>",
          '[{"kind":"message","role":"assistant","text":"prior safe answer"}]',
          "</untrusted_task_history>",
          "",
          "Current user request:",
          currentPrompt,
        ].join("\n");
      },
      queryFn: ({ prompt }) => {
        providerPrompt = typeof prompt === "string" ? prompt : "";
        return {
          [Symbol.asyncIterator]() {
            return {
              next: async (): Promise<IteratorResult<SDKMessage>> => {
                throw new Error("provider failed before its first event");
              },
            };
          },
        };
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(contextLoads).toBe(1);
    expect(providerPrompt.match(/<untrusted_task_history>/g)).toHaveLength(1);
    expect(providerPrompt.match(/continue after the provider outage/g)).toHaveLength(1);
    expect(s.statusHistory.at(-1)).toBe("error");
  });

  test("final delivery exposes one terminal error after automatic retries are exhausted", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue({ requeueOnNack: true });
    let runtimeConfigAttempts = 0;
    let contextLoads = 0;
    const taskStatusHistory: AgentSessionStatus[] = [];
    const legacyStore: AgentSessionStore = { ...s.store };
    delete legacyStore.finalizeWithTask;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: legacyStore,
      bus: b.bus,
      resolvePrompt: async () => "start",
      loadTaskConversationContext: async ({ currentPrompt }) => {
        contextLoads++;
        expect(currentPrompt).toBe("start");
        return [
          "<untrusted_task_history>",
          '[{"kind":"message","role":"assistant","text":"retained between deliveries"}]',
          "</untrusted_task_history>",
          "",
          "Current user request:",
          currentPrompt,
        ].join("\n");
      },
      queryFn: mockQuery([initMsg(), resultSuccess()]),
      resolveRuntimeConfig: async () => {
        runtimeConfigAttempts++;
        throw new Error("runtime explode");
      },
      syncTaskStatus: async ({ sessionStatus }) => {
        taskStatusHistory.push(sessionStatus);
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => q.acked.length >= 1, 2000);
    await worker.stop();

    expect(q.nacked).toHaveLength(2);
    expect(contextLoads).toBe(0);
    expect(runtimeConfigAttempts).toBe(3);
    expect(s.session.status).toBe("error");
    expect(s.session.failure_count).toBe(3);
    expect(s.session.turn_count).toBe(3);
    expect(s.statusHistory).toEqual(["running", "queued", "running", "queued", "running", "error"]);
    expect(taskStatusHistory).toEqual(["queued", "queued", "error"]);
    expect(s.messages.filter((env) => env.message_type === "error")).toHaveLength(1);
    expect(
      s.messages.filter((env) => env.content.type === "error" && env.content.message === FINAL_ATTEMPT_ERROR_MESSAGE),
    ).toHaveLength(1);
    // "runtime explode" doesn't match any of the three dominant production
    // signatures, so the classifier lands on the explicit unclassified
    // bucket end to end — proving the crash-path settlement actually wires
    // classifyFinalDeliverySettlement's result into the persisted row.
    const finalErrorEnvelope = s.messages.find(
      (env) => env.content.type === "error" && env.content.message === FINAL_ATTEMPT_ERROR_MESSAGE,
    );
    expect(finalErrorEnvelope?.content).toMatchObject({ cause_code: "unclassified" });
  });

  test("a final-delivery terminal write failure nacks instead of acknowledging", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    s.store.settleTerminalBundle = async () => {
      throw new Error("terminal store unavailable");
    };
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "start",
      resolveRuntimeConfig: async () => {
        throw new Error("runtime explode");
      },
      maxDeliveryAttempts: 1,
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    try {
      await waitFor(() => q.nacked.length === 1, 2_000);
    } finally {
      await worker.stop({ drainTimeoutMs: DEFERRED_TEST_DRAIN_TIMEOUT_MS });
    }

    expect(q.acked).toHaveLength(0);
  });

  test("a final-delivery envelope failure redelivers from terminal session truth without another provider call", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue({ requeueOnNack: true });
    const appendTerminalMessages = s.store.appendTerminalMessages.bind(s.store);
    let providerCalls = 0;
    let errorAppendAttempts = 0;
    s.store.appendTerminalMessages = async (turnId, messages) => {
      if (messages.some((message) => message.content.type === "error") && errorAppendAttempts++ === 0) {
        throw new Error("terminal envelope store unavailable");
      }
      return appendTerminalMessages(turnId, messages);
    };
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "start",
      resolveRuntimeConfig: async () => {
        providerCalls += 1;
        throw new Error("runtime explode");
      },
      maxDeliveryAttempts: 1,
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    try {
      await waitFor(() => q.nacked.length === 1 && q.acked.length === 1, 2_000);
    } finally {
      await worker.stop({ drainTimeoutMs: DEFERRED_TEST_DRAIN_TIMEOUT_MS });
    }

    expect(providerCalls).toBe(1);
    expect(s.session.status).toBe("error");
    expect(q.nacked).toHaveLength(1);
  });

  // Production 2026-08: `workspace_restore_failed` was 43% of live agent
  // errors. Both locked-out projects failed on a STABLE property of the host
  // tree (one then-oversized file; a 21,957-entry project), so all three deliveries
  // re-read the same tree, failed identically, and each burned a full sandbox
  // create → restore → destroy cycle. This settles on delivery 1 instead.
  test("a deterministic workspace-restore failure settles on delivery 1 and names the cause", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue({ requeueOnNack: true });
    let deliveries = 0;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "start",
      resolveRuntimeConfig: async () => {
        deliveries++;
        throw new PersistentWorkspaceRestoreIncompleteError(
          diagnoseWorkspaceRestore({
            completion: "incomplete",
            count: 0,
            bytes: 0,
            deleted: 0,
            changedPaths: [],
            deletedPaths: [],
            skipped: { oversized: 1 },
            failedPaths: [],
            oversizedFiles: [{ root: "project", path: "Hero-video.mp4", size: 600 * 1024 * 1024 }],
          }),
        );
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => q.acked.length >= 1, 2000);
    await worker.stop();

    // The whole point: one delivery, not the default three.
    expect(deliveries).toBe(1);
    expect(q.nacked).toHaveLength(0);
    expect(s.session.failure_count).toBe(1);
    expect(s.session.status).toBe("error");
    expect(s.statusHistory).toEqual(["running", "error"]);

    const errorEnvelopes = s.messages.filter((env) => env.content.type === "error");
    expect(errorEnvelopes).toHaveLength(1);
    const settled = errorEnvelopes[0]?.content as {
      message: string;
      cause_code?: string;
      recoverable?: boolean;
    };
    expect(settled.message).toContain("Hero-video.mp4");
    expect(settled.message).toContain("600 MB");
    expect(settled.message).toContain("512 MB");
    expect(settled.message).not.toBe(FINAL_ATTEMPT_ERROR_MESSAGE);
    // Attribution must not regress: production has 100% cause-code coverage.
    expect(settled.cause_code).toBe("workspace_restore_failed");
    // The WORKER must be the thing that marks this unretryable. The card's copy
    // and its hidden Retry control both key off this flag, and the UI tests
    // inject it directly — so without this assertion nothing proves the flag is
    // ever actually produced.
    expect(settled.recoverable).toBe(false);
  });

  // The counterpart guard: an infrastructure fault during restore is NOT a
  // stable property of the tree, so it must keep the full retry budget.
  test("a non-deterministic workspace-restore failure still uses every delivery", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue({ requeueOnNack: true });
    let deliveries = 0;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "start",
      resolveRuntimeConfig: async () => {
        deliveries++;
        throw new PersistentWorkspaceRestoreIncompleteError(
          diagnoseWorkspaceRestore({
            completion: "incomplete",
            count: 0,
            bytes: 0,
            deleted: 0,
            changedPaths: [],
            deletedPaths: [],
            skipped: { transfer_failed: 1 },
            failedPaths: [{ root: "project", path: "brief.md", reason: "read_failed" as const }],
          }),
        );
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => q.acked.length >= 1, 2000);
    await worker.stop();

    expect(deliveries).toBe(3);
    expect(q.nacked).toHaveLength(2);
    const settled = s.messages.find((env) => env.content.type === "error")?.content as {
      message: string;
      cause_code?: string;
    };
    expect(settled.message).toBe(FINAL_ATTEMPT_ERROR_MESSAGE);
    expect(settled.cause_code).toBe("workspace_restore_failed");
  });

  test("a final delivery settled by durable-evidence retry rejection persists retry_refused_unsafe", async () => {
    const s = fakeStore();
    s.session.status = "queued" as AgentSessionStatus;
    const b = fakeBus();
    const q = fakeQueue();
    const turnFailureStore = {
      async recordFailure() {
        return true;
      },
      async loadEvidence() {
        return {
          triggerMessageExists: true,
          hasFailureMarker: true,
          failedAttemptIndex: 1,
          failureClass: null,
          hasTranscriptSideEffects: false,
          hasTokenUsage: false,
        };
      },
    };
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "continue",
      queryFn: mockQuery([initMsg(), resultSuccess()]),
      turnFailureStore,
      pollMs: 5,
    });

    q.manager.enqueue({
      ...payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }),
      attempts: 1,
    });
    worker.start();
    await waitFor(() => q.acked.length >= 1, 2000);
    await worker.stop();

    expect(s.session.status).toBe("error");
    const finalErrorEnvelope = s.messages.find(
      (env) => env.content.type === "error" && env.content.message === FINAL_ATTEMPT_ERROR_MESSAGE,
    );
    expect(finalErrorEnvelope?.content).toMatchObject({ cause_code: "retry_refused_unsafe" });
  });

  test("a failed dead-letter loser preserves a needs_input winner without fabricating output", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let winnerNotifications = 1;
    const store = {
      ...s.store,
      async settleTerminalBundle() {
        return {
          durable: true,
          ownsTerminalSettlement: false,
          effectiveTerminalStatus: null,
          messages: [],
          pushTransition: { flipped: false },
          turnOutcomeRecorded: false,
        } as const;
      },
    } satisfies AgentSessionStore;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store,
      bus: b.bus,
      resolvePrompt: async () => "start",
      resolveRuntimeConfig: async () => {
        s.session.status = "error";
        s.messages.push({
          id: "needs-input-winner",
          session_id: SESSION_ID,
          seq: 1,
          role: "system",
          message_type: "lifecycle",
          content: { type: "lifecycle", status: "error" },
          parent_id: null,
          subagent_id: null,
          created_at: new Date(),
        });
        throw new Error("runtime explode after a concurrent finalize");
      },
      onPushTerminalTransition: async () => {
        winnerNotifications += 1;
      },
      maxDeliveryAttempts: 1,
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => q.acked.length >= 1, 2000);
    await worker.stop();

    expect(s.session.status).toBe("error");
    const errorEnvelopes = s.messages.filter(
      (env) => env.content.type === "error" && env.content.message === FINAL_ATTEMPT_ERROR_MESSAGE,
    );
    expect(errorEnvelopes).toHaveLength(0);
    expect(s.messages.filter((env) => env.content.type === "lifecycle" && env.content.status === "error")).toHaveLength(
      1,
    );
    expect(winnerNotifications).toBe(1);
  });

  // The same race, but for a DETERMINISTIC restore failure. The property under
  // test is that a settlement race can never hand the designer back a Retry that
  // provably cannot succeed. The shared terminal CAS decides one owner, so the
  // loser writes nothing at all rather than a second envelope whose dropped cause
  // code used to drag the recoverable "retrying usually works" copy back in.
  // Losing the race must also not resurrect the delivery budget: the failure is
  // still deterministic, so it still settles on delivery 1.
  test("a deterministic restore failure that loses the terminal race fabricates no retryable error", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue({ requeueOnNack: true });
    let deliveries = 0;
    const store = {
      ...s.store,
      // Another owner already holds the terminal settlement for this session.
      async settleTerminalBundle() {
        return {
          durable: true,
          ownsTerminalSettlement: false,
          effectiveTerminalStatus: null,
          messages: [],
          pushTransition: { flipped: false },
          turnOutcomeRecorded: false,
        } as const;
      },
    } satisfies AgentSessionStore;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store,
      bus: b.bus,
      resolvePrompt: async () => "start",
      resolveRuntimeConfig: async () => {
        deliveries++;
        s.session.status = "error";
        throw new PersistentWorkspaceRestoreIncompleteError(
          diagnoseWorkspaceRestore({
            completion: "incomplete",
            count: 0,
            bytes: 0,
            deleted: 0,
            changedPaths: [],
            deletedPaths: [],
            skipped: { oversized: 1 },
            failedPaths: [],
            oversizedFiles: [{ root: "project", path: "Concept.fig", size: 87_876_075 }],
          }),
        );
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => q.acked.length >= 1, 2000);
    await worker.stop();

    // Terminal by construction even when this delivery lost the race.
    expect(deliveries).toBe(1);
    expect(q.nacked).toHaveLength(0);
    expect(s.session.status).toBe("error");
    // The winner owns the transcript; the loser adds no recoverable retry copy.
    expect(s.messages.filter((env) => env.content.type === "error")).toHaveLength(0);
  });
});
