import { describe, expect, test } from "bun:test";
import { StreamError } from "@vercel/sandbox";
import type { RunAgentTurnResult } from "@/agent/loop.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import { executeAgentTurn } from "../agent-turn-execution.ts";
import {
  createProviderRetryAdmission,
  type FinalizeProviderAuthTurnInput,
  type ProviderAuthFinalizationStatePatch,
} from "../provider-retry-admission.ts";
import { VERCEL_SANDBOX_STREAM_CLOSED_CODE, VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE } from "../sandbox-stream-recovery.ts";
import { RetryableTurnFailureError } from "../turn-failure.ts";

interface TestCommit {
  id: string;
  mode?: "successful" | "failed";
  paths?: readonly string[];
}

const deniedDecision = { allowed: false, reason: "side_effects_persisted" } as const;

function runningLifecycleEnvelope(): AgentEventEnvelope {
  return {
    id: "10000000-0000-4000-8000-000000000001",
    session_id: "20000000-0000-4000-8000-000000000002",
    seq: 1,
    role: "system",
    message_type: "lifecycle",
    content: { type: "lifecycle", status: "running" },
    parent_id: null,
    subagent_id: null,
    created_at: new Date("2026-08-28T00:00:00Z"),
  };
}

function createService(input: {
  commit?: (commit: TestCommit) => Promise<void>;
  persistAndAdmit?: () => Promise<
    { allowed: true; failureClass: "spawn_failure" } | { allowed: false; reason: "side_effects_persisted" }
  >;
  order?: string[];
}) {
  return createProviderRetryAdmission<TestCommit>({
    commitTurnProviderReply: input.commit,
    retryCoordinator: {
      persistAndAdmit: input.persistAndAdmit ?? (async () => deniedDecision),
    },
    log: {
      warn(message) {
        input.order?.push(`warn:${message}`);
      },
    },
  });
}

describe("createProviderRetryAdmission", () => {
  test("orders retry admission before one deferred commit and provider-auth finalization", async () => {
    const order: string[] = [];
    const statePatches: unknown[] = [];
    const service = createService({
      order,
      persistAndAdmit: async () => {
        order.push("admission");
        return deniedDecision;
      },
      commit: async () => {
        order.push("commit");
      },
    });

    await service.commitProviderReplyAtBoundary({ id: "failed-reply" }, "failed", "terminal_return");
    await service.admitProviderRetryBeforeSettlement({
      error: new Error("provider stopped"),
      failureClass: "spawn_failure",
      sessionId: "session-1",
      messageId: "message-1",
      failedAttemptIndex: 1,
    });
    const finalization: FinalizeProviderAuthTurnInput = {
      runtime: {
        async finalize(_active, outcome) {
          order.push("finalize");
          expect(outcome.processCompletionReceipt).toEqual({ state: "empty" });
          return {};
        },
      },
      activeTurn: {} as never,
      successful: false,
      streamError: null,
      turnError: new Error("provider stopped"),
      processCompletionReceipt: { state: "empty" },
      onStatePatch: (patch: ProviderAuthFinalizationStatePatch) => statePatches.push(patch),
    };
    await service.finalizeProviderAuthTurn(finalization);
    await service.flushDeferredProviderReplyCommits();
    await service.finalizeProviderAuthTurn(finalization);

    expect(order).toEqual([
      "admission",
      "warn:provider delivery retry denied by durable evidence",
      "commit",
      "finalize",
    ]);
    expect(service.durableProviderReplyCommitted).toBe(true);
    expect(statePatches).toEqual([{ finalized: true }]);
  });

  test("an admitted retry discards deferred commits without duplicating provider work", async () => {
    let commits = 0;
    const service = createService({
      commit: async () => {
        commits += 1;
      },
      persistAndAdmit: async () => ({ allowed: true, failureClass: "spawn_failure" }),
    });

    await service.commitProviderReplyAtBoundary({ id: "must-not-commit" }, "failed", "terminal_return");
    await expect(
      service.admitProviderRetryBeforeSettlement({
        error: new Error("spawn failed"),
        failureClass: "spawn_failure",
        sessionId: "session-1",
        messageId: "message-1",
        failedAttemptIndex: 1,
      }),
    ).rejects.toBeInstanceOf(RetryableTurnFailureError);
    service.releaseTurnResources();
    await service.flushDeferredProviderReplyCommits();

    expect(commits).toBe(0);
    expect(service.durableProviderReplyCommitted).toBe(false);
  });

  test("an admitted retry gives the provider record back first; a record kept denies it with the turn's own failure", async () => {
    const order: string[] = [];
    const admitted = createService({
      order,
      persistAndAdmit: async () => ({ allowed: true, failureClass: "spawn_failure" }),
    });
    const retry = {
      error: new Error("spawn failed"),
      failureClass: "spawn_failure" as const,
      sessionId: "session-1",
      messageId: "message-1",
      failedAttemptIndex: 1,
    };

    await expect(
      admitted.admitProviderRetryBeforeSettlement({
        ...retry,
        retractProviderRun: async () => {
          order.push("retract");
        },
      }),
    ).rejects.toBeInstanceOf(RetryableTurnFailureError);
    expect(order).toEqual(["retract"]);

    let commits = 0;
    const kept = createService({
      order,
      commit: async () => {
        commits += 1;
      },
      persistAndAdmit: async () => ({ allowed: true, failureClass: "spawn_failure" }),
    });
    await kept.commitProviderReplyAtBoundary({ id: "failed-reply" }, "failed", "terminal_return");
    await expect(
      kept.admitProviderRetryBeforeSettlement({
        ...retry,
        retractProviderRun: async () => {
          throw new Error("This turn's provider record is not the worker's own to give back");
        },
      }),
    ).resolves.toBeUndefined();
    // Denied, so the failed reply is saved and the turn settles with its own error.
    expect(commits).toBe(1);
    expect(order.at(-1)).toBe("warn:provider delivery retry denied by durable evidence");
  });

  test("propagates both admission and receipt failures without retrying an unknown commit", async () => {
    let commits = 0;
    const admissionError = new Error("retry evidence unavailable");
    const receiptError = new Error("receipt commit unavailable");
    const service = createService({
      persistAndAdmit: async () => {
        throw admissionError;
      },
      commit: async () => {
        commits += 1;
        throw receiptError;
      },
    });

    await service.commitProviderReplyAtBoundary({ id: "failed-reply" }, "failed", "terminal_return");
    const thrown = await service
      .admitProviderRetryBeforeSettlement({
        error: new Error("provider stopped"),
        failureClass: "spawn_failure",
        sessionId: "session-1",
        messageId: "message-1",
        failedAttemptIndex: 1,
      })
      .catch((error) => error);
    await service.flushDeferredProviderReplyCommits();

    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([admissionError, receiptError]);
    expect(commits).toBe(1);
  });

  test.each([
    "stale_session",
    "vanished_sandbox",
  ] as const)("%s recovery failure durably commits its touched-file receipt before release", async (recoveryKind) => {
    const recoveryError = new Error(`${recoveryKind} recovery failed`);
    const committed: TestCommit[] = [];
    const service = createService({
      commit: async (commit) => {
        committed.push(commit);
      },
    });
    let providerCalls = 0;
    let replacementCalls = 0;
    const staleError = new Error("No conversation found with session ID: old-session");
    async function* vanishedEvents() {
      yield runningLifecycleEnvelope();
      throw new StreamError(
        VERCEL_SANDBOX_STREAM_CLOSED_CODE,
        VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE,
        "vanished-sandbox",
      );
    }
    async function* noEvents() {}

    const thrown = await executeAgentTurn({
      sessionId: "session-1",
      provider: "claude",
      initialSdkSessionId: "old-session",
      staleProviderSessionId: "old-session",
      buildTurnInput: () => ({}) as never,
      store: {
        async latestSeq() {
          return 0;
        },
        async appendMessage() {},
        async updateProviderSessionId() {
          if (recoveryKind === "stale_session") throw recoveryError;
        },
        async loadMessages() {
          return [];
        },
      },
      bus: { publish() {} },
      providerAuthSelection: null,
      log: { warn() {} },
      observeEvent() {},
      onVideoFailure() {},
      onMediaUsage() {},
      onConnectorCall() {},
      onGeneratedVideo() {},
      commitCompletedAssistantMessages: async (_messages, files, mode, boundary) => {
        const commit = { id: recoveryKind, mode, paths: files.map((file) => file.path) };
        await service.commitProviderReplyAtBoundary(commit, mode, boundary);
      },
      run: () => {
        providerCalls += 1;
        return {
          events: recoveryKind === "vanished_sandbox" ? vanishedEvents() : noEvents(),
          done: Promise.resolve({
            providerSessionId: "old-session",
            sdkSessionId: "old-session",
            error: recoveryKind === "stale_session" ? staleError : null,
            usage: null,
            budgetPaused: false,
            settlement: {
              productOutcome: "failed",
              safetyGuardOutcome: "clear",
              providerOperational: { observed: true, runStarted: true, failureKind: null },
            },
            touchedFiles: [{ path: "first-attempt.txt", deleted: false, kind: "file" }],
            turnContextTokens: null,
          }),
        } satisfies RunAgentTurnResult;
      },
      ...(recoveryKind === "vanished_sandbox"
        ? {
            sandboxRecovery: {
              runtime: "vercel" as const,
              authSource: "studio" as const,
              providerAdmissionState: async () => "absent" as const,
              replaceVanished: async () => {
                replacementCalls += 1;
                throw recoveryError;
              },
            },
          }
        : {}),
      signal: new AbortController().signal,
    }).catch((error) => error);

    service.releaseTurnResources();
    await service.flushDeferredProviderReplyCommits();

    expect(thrown).toBe(recoveryError);
    expect(providerCalls).toBe(1);
    expect(replacementCalls).toBe(recoveryKind === "vanished_sandbox" ? 1 : 0);
    expect(committed).toEqual([{ id: recoveryKind, mode: "failed", paths: ["first-attempt.txt"] }]);
    expect(service.durableProviderReplyCommitted).toBe(true);
  });

  test.each([
    "stale_session",
    "vanished_sandbox",
  ] as const)("%s recovered success leaves no stale failed receipt to flush", async (recoveryKind) => {
    const committed: TestCommit[] = [];
    const service = createService({
      commit: async (commit) => {
        committed.push(commit);
      },
    });
    let providerCalls = 0;
    let replacementCalls = 0;
    const staleError = new Error("No conversation found with session ID: old-session");
    async function* vanishedEvents() {
      yield runningLifecycleEnvelope();
      throw new StreamError(
        VERCEL_SANDBOX_STREAM_CLOSED_CODE,
        VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE,
        "vanished-sandbox",
      );
    }
    async function* noEvents() {}

    const result = await executeAgentTurn({
      sessionId: "session-1",
      provider: "claude",
      initialSdkSessionId: "old-session",
      staleProviderSessionId: "old-session",
      buildTurnInput: () => ({}) as never,
      store: {
        async latestSeq() {
          return 0;
        },
        async appendMessage() {},
        async updateProviderSessionId() {},
        async loadMessages() {
          return [];
        },
      },
      bus: { publish() {} },
      providerAuthSelection: null,
      log: { warn() {} },
      observeEvent() {},
      onVideoFailure() {},
      onMediaUsage() {},
      onConnectorCall() {},
      onGeneratedVideo() {},
      commitCompletedAssistantMessages: async (_messages, files, mode, boundary) => {
        const commit = { id: recoveryKind, mode, paths: files.map((file) => file.path) };
        await service.commitProviderReplyAtBoundary(commit, mode, boundary);
      },
      run: () => {
        providerCalls += 1;
        const firstAttempt = providerCalls === 1;
        return {
          events: firstAttempt && recoveryKind === "vanished_sandbox" ? vanishedEvents() : noEvents(),
          done: Promise.resolve({
            providerSessionId: firstAttempt ? "old-session" : "fresh-session",
            sdkSessionId: firstAttempt ? "old-session" : "fresh-session",
            error: firstAttempt && recoveryKind === "stale_session" ? staleError : null,
            usage: null,
            budgetPaused: false,
            settlement: {
              productOutcome: firstAttempt ? "failed" : "completed",
              safetyGuardOutcome: "clear",
              providerOperational: { observed: true, runStarted: true, failureKind: null },
            },
            touchedFiles: [
              { path: firstAttempt ? "first-attempt.txt" : "second-attempt.txt", deleted: false, kind: "file" },
            ],
            turnContextTokens: null,
          }),
        } satisfies RunAgentTurnResult;
      },
      ...(recoveryKind === "vanished_sandbox"
        ? {
            sandboxRecovery: {
              runtime: "vercel" as const,
              authSource: "studio" as const,
              providerAdmissionState: async () => "absent" as const,
              replaceVanished: async () => {
                replacementCalls += 1;
                return "replaced" as const;
              },
            },
          }
        : {}),
      signal: new AbortController().signal,
    });

    await service.flushDeferredProviderReplyCommits();
    service.releaseTurnResources();

    expect(result.error).toBeNull();
    expect(providerCalls).toBe(2);
    expect(replacementCalls).toBe(recoveryKind === "vanished_sandbox" ? 1 : 0);
    expect(committed).toEqual([
      { id: recoveryKind, mode: "successful", paths: ["first-attempt.txt", "second-attempt.txt"] },
    ]);
    expect(service.durableProviderReplyCommitted).toBe(true);
  });

  test("aggregates recovery and receipt-store failures without retrying the unknown write", async () => {
    const recoveryError = new Error("stale-session state write failed");
    const receiptError = new Error("receipt store outcome unknown");
    let commitAttempts = 0;
    const service = createService({
      commit: async () => {
        commitAttempts += 1;
        throw receiptError;
      },
    });
    async function* noEvents() {}

    const thrown = await executeAgentTurn({
      sessionId: "session-1",
      provider: "claude",
      initialSdkSessionId: "old-session",
      staleProviderSessionId: "old-session",
      buildTurnInput: () => ({}) as never,
      store: {
        async latestSeq() {
          return 0;
        },
        async appendMessage() {},
        async updateProviderSessionId() {
          throw recoveryError;
        },
        async loadMessages() {
          return [];
        },
      },
      bus: { publish() {} },
      providerAuthSelection: null,
      log: { warn() {} },
      observeEvent() {},
      onVideoFailure() {},
      onMediaUsage() {},
      onConnectorCall() {},
      onGeneratedVideo() {},
      commitCompletedAssistantMessages: async (_messages, files, mode, boundary) => {
        const commit = { id: "stale_session", mode, paths: files.map((file) => file.path) };
        await service.commitProviderReplyAtBoundary(commit, mode, boundary);
      },
      run: () => ({
        events: noEvents(),
        done: Promise.resolve({
          providerSessionId: "old-session",
          sdkSessionId: "old-session",
          error: new Error("No conversation found with session ID: old-session"),
          usage: null,
          budgetPaused: false,
          settlement: {
            productOutcome: "failed",
            safetyGuardOutcome: "clear",
            providerOperational: { observed: true, runStarted: true, failureKind: null },
          },
          touchedFiles: [{ path: "first-attempt.txt", deleted: false, kind: "file" }],
          turnContextTokens: null,
        }),
      }),
      signal: new AbortController().signal,
    }).catch((error) => error);

    await service.flushDeferredProviderReplyCommits();
    service.releaseTurnResources();

    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([recoveryError, receiptError]);
    expect(commitAttempts).toBe(1);
    expect(service.durableProviderReplyCommitted).toBe(false);
  });

  test("preserves functional status and credential-release containment without cleanup state", async () => {
    const order: string[] = [];
    const patches: unknown[] = [];
    const service = createService({});
    const releaseContainment = async () => {
      order.push("release-containment");
    };

    await service.finalizeProviderAuthTurn({
      runtime: {
        async finalize(_active, outcome) {
          order.push("finalize");
          expect(outcome).toMatchObject({
            successful: false,
            errorMessage: "stream failed",
            processCompletionReceipt: { state: "empty" },
          });
          return {
            statusWriteFailed: true,
            credentialReleaseFailed: true,
            releaseContainment,
          };
        },
      },
      activeTurn: {} as never,
      successful: false,
      streamError: new Error("stream failed"),
      turnError: null,
      processCompletionReceipt: { state: "empty" },
      onStatePatch: (patch) => patches.push(patch),
    });
    await service.finalizeProviderAuthTurn({
      runtime: undefined,
      activeTurn: null,
      successful: false,
      streamError: null,
      turnError: null,
      processCompletionReceipt: null,
      onStatePatch: (patch) => patches.push(patch),
    });

    expect(order).toEqual(["finalize"]);
    expect(patches).toEqual([
      {
        finalized: true,
        statusWriteFailed: true,
        credentialReleaseFailed: true,
        releaseContainment,
      },
    ]);
  });

  test("a generic finalizer rejection is one-shot and leaves containment indeterminate", async () => {
    const patches: unknown[] = [];
    const service = createService({});
    let finalizeCalls = 0;
    const finalization = {
      runtime: {
        async finalize() {
          finalizeCalls += 1;
          throw new Error("provider auth finalizer crashed");
        },
      },
      activeTurn: {} as never,
      successful: false,
      streamError: null,
      turnError: null,
      processCompletionReceipt: { state: "empty" as const },
      onStatePatch: (patch: unknown) => patches.push(patch),
    };

    await expect(service.finalizeProviderAuthTurn(finalization)).rejects.toThrow("provider auth finalizer crashed");
    await expect(service.finalizeProviderAuthTurn(finalization)).resolves.toBeUndefined();
    expect(finalizeCalls).toBe(1);
    expect(patches).toEqual([
      {
        finalized: true,
        statusWriteFailed: true,
        credentialReleaseFailed: true,
        releaseContainment: null,
      },
    ]);
  });

  test("flushes a budget-paused non-aborted touched-file receipt exactly once", async () => {
    const commits: TestCommit[] = [];
    const service = createService({
      commit: async (commit) => {
        commits.push(commit);
      },
    });
    const controller = new AbortController();
    const touchedFiles = [{ path: "draft.txt", deleted: false, kind: "file" as const }];
    let nextSeq = 0;

    const attempt = await executeAgentTurn({
      sessionId: "session-1",
      provider: "claude",
      initialSdkSessionId: null,
      staleProviderSessionId: null,
      buildTurnInput: () => ({}) as never,
      store: {
        async latestSeq() {
          return nextSeq;
        },
        async appendMessage() {
          nextSeq += 1;
        },
        async updateProviderSessionId() {},
        async loadMessages() {
          return [];
        },
      },
      bus: { publish() {} },
      providerAuthSelection: null,
      log: { warn() {} },
      observeEvent() {},
      onVideoFailure() {},
      onMediaUsage() {},
      onConnectorCall() {},
      onGeneratedVideo() {},
      commitCompletedAssistantMessages: async (_messages, files, mode) => {
        await service.commitProviderReplyAtBoundary(
          { id: "budget-pause", paths: files.map((file) => file.path) },
          mode,
          "terminal_return",
        );
      },
      run: () =>
        ({
          events: (async function* (): AsyncGenerator<AgentEventEnvelope> {})(),
          done: Promise.resolve({
            providerSessionId: "provider-session",
            sdkSessionId: "provider-session",
            error: null,
            usage: null,
            budgetPaused: true,
            settlement: {
              productOutcome: "not_settled",
              safetyGuardOutcome: "budget_paused",
              providerOperational: { observed: true, runStarted: true, failureKind: null },
            },
            touchedFiles,
            turnContextTokens: null,
          }),
        }) satisfies RunAgentTurnResult,
      signal: controller.signal,
    });

    expect(controller.signal.aborted).toBe(false);
    expect(attempt.budgetPaused).toBe(true);
    expect(attempt.touchedFiles).toEqual(touchedFiles);
    expect(commits).toEqual([]);

    await service.admitProviderRetryBeforeSettlement({
      error: null,
      failureClass: null,
      sessionId: "session-1",
      messageId: "message-1",
      failedAttemptIndex: 1,
    });
    await service.flushDeferredProviderReplyCommits();

    expect(commits).toEqual([{ id: "budget-pause", paths: ["draft.txt"] }]);
  });
});
