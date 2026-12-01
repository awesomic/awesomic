import { describe, expect, test } from "bun:test";
import { StreamError } from "@vercel/sandbox";
import type { RunAgentTurnInput, RunAgentTurnResult } from "@/agent/loop.ts";
import { ProviderSubscriptionTurnError } from "@/agent/provider-auth/errors.ts";
import { PROVIDER_REQUEST_TOO_LARGE_HINT } from "@/agent/provider-auth/failure-classifier.ts";
import { DetachedLogStreamError, transportStatusSuffix } from "@/agent/providers/provider-output.ts";
import {
  PROVIDER_SUBSCRIPTION_ERROR_COPY,
  ProviderSubscriptionErrorCode,
} from "@/integrations/provider-subscription-contract.ts";
import type { ProviderAuthSelectionRow } from "@/integrations/provider-subscription-store.ts";
import { PrivateFsOperationIndeterminateError } from "@/sandbox/backend.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import { bindProviderAuthTerminalFailure, executeAgentTurn } from "../agent-turn-execution.ts";
import { VERCEL_SANDBOX_STREAM_CLOSED_CODE, VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE } from "../sandbox-stream-recovery.ts";

const sessionId = "20000000-0000-4000-8000-000000000002";
const personalSelection: ProviderAuthSelectionRow = {
  id: "30000000-0000-4000-8000-000000000003",
  agent_session_id: sessionId,
  message_id: "40000000-0000-4000-8000-000000000004",
  provider: "claude",
  auth_source: "user_subscription",
  selection_reason: null,
  actor_user_id_snapshot: "50000000-0000-4000-8000-000000000005",
  account_id_snapshot: "60000000-0000-4000-8000-000000000006",
  account_label_snapshot: "Personal Claude",
  auth_epoch_snapshot: "70000000-0000-4000-8000-000000000007",
  funding_source: "personal_subscription",
  created_at: "2026-07-27T21:00:00Z",
};

function envelope(overrides: Partial<AgentEventEnvelope> = {}): AgentEventEnvelope {
  return {
    id: "10000000-0000-4000-8000-000000000001",
    session_id: sessionId,
    seq: 1,
    role: "assistant",
    message_type: "message",
    content: { type: "message", role: "assistant", text: "hello" },
    parent_id: null,
    subagent_id: null,
    created_at: new Date("2026-08-03T00:00:00Z"),
    ...overrides,
  };
}

function completedTurn(
  events: AsyncGenerator<AgentEventEnvelope, void, void>,
  error: Error | null = null,
): RunAgentTurnResult {
  return {
    events,
    done: Promise.resolve({
      providerSessionId: null,
      sdkSessionId: null,
      error,
      usage: null,
      budgetPaused: false,
      settlement: {} as never,
      touchedFiles: [],
      turnContextTokens: null,
    }),
  };
}

function executionHarness(overrides: Partial<Parameters<typeof executeAgentTurn>[0]> = {}) {
  const persisted: AgentEventEnvelope[] = [];
  const published: AgentEventEnvelope[] = [];
  const updatedProviderSessionIds: Array<string | null> = [];
  return {
    persisted,
    published,
    updatedProviderSessionIds,
    input: {
      sessionId,
      provider: "claude",
      initialSdkSessionId: "old-session",
      staleProviderSessionId: "old-session",
      buildTurnInput: () => ({}) as RunAgentTurnInput,
      store: {
        latestSeq: async () => 0,
        appendMessage: async (value: AgentEventEnvelope) => {
          persisted.push(value);
        },
        updateProviderSessionId: async (_id: string, value: string | null) => {
          updatedProviderSessionIds.push(value);
        },
        loadMessages: async () => persisted,
      },
      bus: { publish: (value: AgentEventEnvelope) => published.push(value) },
      providerAuthSelection: null,
      log: { warn: () => undefined },
      observeEvent: () => undefined,
      onVideoFailure: () => undefined,
      onMediaUsage: () => undefined,
      onConnectorCall: () => undefined,
      onGeneratedVideo: () => undefined,
      signal: new AbortController().signal,
      ...overrides,
    },
  };
}

describe("executeAgentTurn", () => {
  test("announces the provider hand-off only when the runner is actually invoked", async () => {
    const order: string[] = [];
    async function* events() {}
    const started = executionHarness({
      onProviderRunStarting: () => order.push("starting"),
      run: () => {
        order.push("run");
        return completedTurn(events());
      },
    });
    await executeAgentTurn(started.input);
    expect(order).toEqual(["starting", "run"]);

    // A Stop that lands before the hand-off never reaches the provider, so the
    // caller must still see the turn as pre-provider and retire its sandbox.
    const stop = new AbortController();
    stop.abort("agent_user_stop");
    const stopped: string[] = [];
    const aborted = executionHarness({
      signal: stop.signal,
      onProviderRunStarting: () => stopped.push("starting"),
      run: () => {
        stopped.push("run");
        return completedTurn(events());
      },
    });
    await expect(executeAgentTurn(aborted.input)).rejects.toBe("agent_user_stop");
    expect(stopped).toEqual([]);
  });

  test("defers assistant reply durability until the provider completion receipt", async () => {
    async function* events() {
      yield envelope({ seq: 1, content: { type: "message", role: "assistant", text: "Finished." } });
    }
    const committed: AgentEventEnvelope[][] = [];
    const harness = executionHarness({
      commitCompletedAssistantMessages: async (messages) => {
        committed.push([...messages]);
      },
      run: () => ({
        events: events(),
        done: Promise.resolve({
          providerSessionId: null,
          sdkSessionId: null,
          error: null,
          usage: null,
          budgetPaused: false,
          settlement: { productOutcome: "completed" } as never,
          touchedFiles: [],
          turnContextTokens: null,
        }),
      }),
    });

    const result = await executeAgentTurn(harness.input);

    expect(harness.persisted).toEqual([]);
    expect(harness.published).toHaveLength(1);
    expect(committed).toEqual([
      [expect.objectContaining({ content: { type: "message", role: "assistant", text: "Finished." } })],
    ]);
    expect(result.providerReplyCommitted).toBe(true);
  });

  test("a reply streamed before the provider ended in error stays, as a failed-mode commit", async () => {
    async function* events() {
      yield envelope({ seq: 1, content: { type: "message", role: "assistant", text: "Almost finished." } });
    }
    const committed: Array<{ texts: string[]; mode: string }> = [];
    const harness = executionHarness({
      commitCompletedAssistantMessages: async (messages, _files, mode) => {
        committed.push({ texts: messages.map((m) => (m.content.type === "message" ? m.content.text : "")), mode });
      },
      run: () => ({
        events: events(),
        done: Promise.resolve({
          providerSessionId: null,
          sdkSessionId: null,
          error: new Error("provider ended without completion"),
          usage: null,
          budgetPaused: false,
          settlement: { productOutcome: "failed" } as never,
          touchedFiles: [],
          turnContextTokens: null,
        }),
      }),
    });

    const result = await executeAgentTurn(harness.input);

    expect(harness.published).toHaveLength(1);
    // Never written row by row: the worker holds a failed commit until retry
    // is denied, so a rerun turn cannot store this reply beside its own.
    expect(harness.persisted).toEqual([]);
    expect(committed).toEqual([{ texts: ["Almost finished."], mode: "failed" }]);
    expect(result.providerReplyCommitted).toBe(true);
  });

  test("replies streamed before an indeterminate provider exit are committed once, in order", async () => {
    // Production 2026-10-09: two visible replies, then the exit wait timed out.
    // The rows the person watched arrive were gone after reload.
    const indeterminate = new PrivateFsOperationIndeterminateError("Provider command exit is indeterminate", {
      cause: new DetachedLogStreamError(new DOMException("The operation timed out.", "TimeoutError")),
    });
    async function* events() {
      yield envelope({ seq: 1, role: "assistant", message_type: "thinking", content: { type: "thinking", text: "t" } });
      yield envelope({ id: crypto.randomUUID(), seq: 2, content: { type: "message", role: "assistant", text: "A" } });
      yield envelope({ id: crypto.randomUUID(), seq: 3, content: { type: "message", role: "assistant", text: "B" } });
      yield envelope({
        id: crypto.randomUUID(),
        seq: 4,
        role: "system",
        message_type: "error",
        content: { type: "error", message: "Provider command exit is indeterminate", recoverable: true },
      });
    }
    const commits: Array<{ seqs: number[]; mode: string; boundary: string }> = [];
    const harness = executionHarness({
      commitCompletedAssistantMessages: async (messages, _files, mode, boundary) => {
        commits.push({ seqs: messages.map((m) => m.seq), mode, boundary });
      },
      run: () => ({
        events: events(),
        done: Promise.resolve({
          providerSessionId: "claude-session-1",
          sdkSessionId: null,
          error: indeterminate,
          usage: null,
          budgetPaused: false,
          settlement: { productOutcome: "failed" } as never,
          touchedFiles: [],
          turnContextTokens: null,
        }),
      }),
    });

    await executeAgentTurn(harness.input);

    expect(harness.persisted.map((row) => row.message_type)).toEqual(["thinking", "error"]);
    expect(commits).toEqual([{ seqs: [2, 3], mode: "failed", boundary: "terminal_return" }]);
  });

  test("a rejected turn.done still commits the replies it streamed", async () => {
    async function* events() {
      yield envelope({ seq: 1, content: { type: "message", role: "assistant", text: "Streamed." } });
    }
    const commits: Array<{ count: number; mode: string }> = [];
    const harness = executionHarness({
      commitCompletedAssistantMessages: async (messages, _files, mode) => {
        commits.push({ count: messages.length, mode });
      },
      run: () => ({ events: events(), done: Promise.reject(new Error("cleanup failed")) }),
    });

    await executeAgentTurn(harness.input);

    expect(commits).toEqual([{ count: 1, mode: "failed" }]);
  });

  test("atomically seeds a failed-mode settlement boundary for a no-reply file effect", async () => {
    async function* events() {}
    const commits: Array<{ messages: readonly AgentEventEnvelope[]; mode: string; paths: string[] }> = [];
    const harness = executionHarness({
      commitCompletedAssistantMessages: async (messages, touchedFiles, mode) => {
        commits.push({ messages: [...messages], mode, paths: touchedFiles.map((file) => file.path) });
      },
      run: () => ({
        events: events(),
        done: Promise.resolve({
          providerSessionId: null,
          sdkSessionId: null,
          error: new Error("provider stopped after write"),
          usage: null,
          budgetPaused: false,
          settlement: { productOutcome: "failed" } as never,
          touchedFiles: [{ path: "draft.txt", deleted: false, kind: "file" as const }],
          turnContextTokens: null,
        }),
      }),
    });

    const result = await executeAgentTurn(harness.input);

    expect(commits).toEqual([{ messages: [], mode: "failed", paths: ["draft.txt"] }]);
    expect(result.providerReplyCommitted).toBe(true);
  });

  test("the turn's manifest keeps the bytes each write left and replaced, for the Drive overwrite notice", async () => {
    // RL3: X's own edit was tracked with its bytes, but this layer dropped them,
    // so X never learned that Y saved over it while X was still running.
    async function* events() {}
    const harness = executionHarness({
      run: () => ({
        events: events(),
        done: Promise.resolve({
          providerSessionId: null,
          sdkSessionId: null,
          error: null,
          usage: null,
          budgetPaused: false,
          settlement: { productOutcome: "completed" } as never,
          touchedFiles: [
            { path: "a.html", deleted: false, writtenSha256: ["after-x"], replacedSha256: ["before-x"] },
            { path: "b.html", deleted: false, writtenSha256: [null] },
          ],
          turnContextTokens: null,
        }),
      }),
    });

    const result = await executeAgentTurn(harness.input);

    expect(result.touchedFiles).toEqual([
      { path: "a.html", deleted: false, writtenSha256: ["after-x"], replacedSha256: ["before-x"] },
      { path: "b.html", deleted: false, writtenSha256: [null] },
    ]);
  });

  test("commits a deferred assistant reply as failed when the provider iterator throws after tool progress", async () => {
    async function* events() {
      yield envelope({ seq: 1, content: { type: "message", role: "assistant", text: "Almost finished." } });
      yield envelope({
        seq: 2,
        message_type: "tool_use",
        content: { type: "tool_use", toolName: "writeToolCall", toolUseId: "write-1", input: { path: "scripted.txt" } },
      });
      yield envelope({
        seq: 3,
        role: "tool",
        message_type: "tool_result",
        content: { type: "tool_result", toolUseId: "write-1", output: { ok: true }, isError: false },
      });
      throw new Error("provider iterator crashed");
    }
    const committed: Array<{ seqs: number[]; mode: string }> = [];
    const harness = executionHarness({
      commitCompletedAssistantMessages: async (messages, _files, mode) => {
        committed.push({ seqs: messages.map((m) => m.seq), mode });
      },
      run: () => ({
        events: events(),
        done: Promise.resolve({
          providerSessionId: null,
          sdkSessionId: null,
          error: null,
          usage: null,
          budgetPaused: false,
          settlement: { productOutcome: "completed" } as never,
          touchedFiles: [],
          turnContextTokens: null,
        }),
      }),
    });

    const result = await executeAgentTurn(harness.input);

    expect(result.streamErr).toBeInstanceOf(Error);
    expect(harness.persisted.map((entry) => entry.message_type)).toEqual(["tool_use", "tool_result"]);
    // Never a successful completion: the turn failed, so the worker holds it until retry is denied.
    expect(committed).toEqual([{ seqs: [1], mode: "failed" }]);
  });

  test("shows an event only after its insert resolves", async () => {
    const order: string[] = [];
    let releasePersist: (() => void) | undefined;
    let persistReached: (() => void) | undefined;
    const persisted = new Promise<void>((resolve) => {
      releasePersist = resolve;
    });
    const persistStarted = new Promise<void>((resolve) => {
      persistReached = resolve;
    });
    async function* events() {
      yield envelope({
        message_type: "tool_use",
        content: { type: "tool_use", toolName: "Read", toolUseId: "t", input: {} },
      });
    }
    const harness = executionHarness({
      store: {
        latestSeq: async () => 0,
        appendMessage: () => {
          order.push("persist-start");
          persistReached?.();
          return persisted.then(() => {
            order.push("persist-done");
          });
        },
        updateProviderSessionId: async () => undefined,
        loadMessages: async () => [],
      },
      bus: { publish: () => order.push("publish") },
      run: () => completedTurn(events()),
    });
    const result = executeAgentTurn(harness.input);
    await persistStarted;
    await Bun.sleep(0);
    expect(order).toEqual(["persist-start"]);
    releasePersist?.();
    await result;
    expect(order).toEqual(["persist-start", "persist-done", "publish"]);
  });

  test("never shows an event whose insert was rejected", async () => {
    const rejected = envelope({
      seq: 2,
      id: "10000000-0000-4000-8000-000000000002",
      message_type: "tool_use",
      content: { type: "tool_use", toolName: "Read", toolUseId: "t", input: {} },
    });
    async function* events() {
      yield envelope({ message_type: "thinking", content: { type: "thinking", text: "plan" } });
      yield rejected;
    }
    const harness = executionHarness({ run: () => completedTurn(events()) });
    const appendMessage = harness.input.store.appendMessage;
    harness.input.store.appendMessage = async (value: AgentEventEnvelope) => {
      if (value.id === rejected.id) throw new Error("insert rejected");
      await appendMessage(value);
    };

    const result = await executeAgentTurn(harness.input);

    expect(result.streamErr).toBeInstanceOf(Error);
    expect(harness.published.map((entry) => entry.seq)).toEqual([1]);
    expect(harness.persisted.map((entry) => entry.seq)).toEqual([1]);
  });

  test("retains durable event persistence when publication throws", async () => {
    async function* events() {
      yield envelope();
    }
    const harness = executionHarness({
      bus: {
        publish: () => {
          throw new Error("redis unavailable");
        },
      },
      run: () => completedTurn(events()),
    });

    await executeAgentTurn(harness.input);
    expect(harness.persisted).toHaveLength(1);
  });

  test("a call through the author's own app is marked in both the stored and the published envelope", async () => {
    const appCall = envelope({
      message_type: "tool_use",
      content: { type: "tool_use", toolName: "mcp__apps__apps_run", toolUseId: "call-1", input: {} },
    });
    const readCall = envelope({
      seq: 2,
      message_type: "tool_use",
      content: { type: "tool_use", toolName: "Read", toolUseId: "call-2", input: {} },
    });
    async function* events() {
      yield appCall;
      yield readCall;
    }
    const harness = executionHarness({
      personalConnection: { ownerName: "Alex", servers: new Map([["apps", "app"]]), keys: false, github: false },
      run: () => completedTurn(events()),
    });

    await executeAgentTurn(harness.input);
    const mark = { personal_connection: { kind: "app", owner_name: "Alex" } };
    expect(harness.persisted[0]?.content).toMatchObject(mark);
    expect(harness.published[0]?.content).toMatchObject(mark);
    expect(harness.persisted[1]?.content).not.toHaveProperty("personal_connection");
  });

  test("attributes personal terminal failures before persistence without attributing Studio failures", async () => {
    const terminal = envelope({
      role: "system",
      message_type: "lifecycle",
      content: { type: "lifecycle", status: "error", error_code: "auth_expired" },
    });
    async function* events() {
      yield terminal;
    }
    const harness = executionHarness({
      providerAuthSelection: personalSelection,
      run: () => completedTurn(events()),
    });

    await executeAgentTurn(harness.input);
    expect(harness.persisted[0]?.parent_id).toBe(personalSelection.message_id);
    expect(harness.persisted[0]?.content).toMatchObject({ auth_source: "user_subscription", provider: "claude" });
    expect(
      bindProviderAuthTerminalFailure(terminal, {
        ...personalSelection,
        auth_source: "studio",
        account_id_snapshot: null,
        account_label_snapshot: null,
        auth_epoch_snapshot: null,
        funding_source: "studio",
      }),
    ).toBe(terminal);
  });

  test("keeps transient personal Codex contention out of the transcript while preserving the typed result", async () => {
    const contention = new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.AccountInUse);
    const transient = envelope({
      role: "system",
      message_type: "error",
      content: {
        type: "error",
        message: PROVIDER_SUBSCRIPTION_ERROR_COPY[ProviderSubscriptionErrorCode.AccountInUse],
        recoverable: true,
      },
    });
    async function* events() {
      yield transient;
    }
    const harness = executionHarness({
      provider: "codex",
      providerAuthSelection: { ...personalSelection, provider: "codex" },
      run: () => completedTurn(events(), contention),
    });

    const result = await executeAgentTurn(harness.input);
    expect(harness.persisted).toEqual([]);
    expect(harness.published).toEqual([]);
    expect(result.sawPersistedFailureEvent).toBe(false);
    expect(result.error).toBe(contention);
  });

  test.each([
    "claude",
    "codex",
  ] as const)("does not infer a personal %s provider-limit control signal from user-visible copy", async (provider) => {
    const providerLimit = new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.ProviderLimit);
    const mirror = envelope({
      role: "system",
      message_type: "error",
      content: {
        type: "error",
        message: PROVIDER_SUBSCRIPTION_ERROR_COPY[ProviderSubscriptionErrorCode.ProviderLimit],
        recoverable: true,
      },
    });
    async function* events() {
      yield mirror;
    }
    const harness = executionHarness({
      provider,
      providerAuthSelection: { ...personalSelection, provider },
      run: () => completedTurn(events(), providerLimit),
    });

    const result = await executeAgentTurn(harness.input);

    expect(harness.persisted).toEqual([mirror]);
    expect(harness.published).toEqual([mirror]);
    expect(result.sawPersistedFailureEvent).toBe(true);
    expect(result.error).toBe(providerLimit);
  });

  test("does not hide generic personal provider errors", async () => {
    const generic = envelope({
      role: "system",
      message_type: "error",
      content: { type: "error", message: "Personal provider turn failed.", recoverable: true },
    });
    async function* events() {
      yield generic;
    }
    const harness = executionHarness({
      provider: "codex",
      providerAuthSelection: { ...personalSelection, provider: "codex" },
      run: () => completedTurn(events(), new Error("Personal provider turn failed.")),
    });

    const result = await executeAgentTurn(harness.input);

    expect(harness.persisted).toEqual([generic]);
    expect(harness.published).toEqual([generic]);
    expect(result.sawPersistedFailureEvent).toBe(true);
  });

  test("a recovered tool error does not count as a persisted turn failure", async () => {
    // A tool the agent recovered from (a missing-file read) must not suppress
    // the worker's own turn-failure message; only an already-surfaced error
    // envelope explains a failed turn to the user.
    async function* events() {
      yield envelope({
        seq: 1,
        role: "tool",
        message_type: "tool_result",
        content: {
          type: "tool_result",
          toolUseId: "call_missing_file",
          output: { error: { errorMessage: "File not found" } },
          isError: true,
        },
      });
    }
    const harness = executionHarness({ run: () => completedTurn(events()) });

    const result = await executeAgentTurn(harness.input);
    expect(result.sawPersistedFailureEvent).toBe(false);
  });

  test("an already-surfaced error envelope counts as a persisted turn failure", async () => {
    async function* events() {
      yield envelope({
        seq: 1,
        role: "system",
        message_type: "error",
        content: { type: "error", message: "Agent provider failed", recoverable: true },
      });
    }
    const harness = executionHarness({ run: () => completedTurn(events()) });

    const result = await executeAgentTurn(harness.input);
    expect(result.sawPersistedFailureEvent).toBe(true);
  });

  test("awaits turn.done after an event-stream failure", async () => {
    let doneResolved = false;
    async function* events() {
      yield envelope();
      throw new Error("stream failed");
    }
    const harness = executionHarness({
      run: () => ({
        events: events(),
        done: Promise.resolve({
          providerSessionId: null,
          sdkSessionId: null,
          error: new Error("terminal failure"),
          usage: null,
          budgetPaused: false,
          settlement: {} as never,
          touchedFiles: [],
          turnContextTokens: null,
        }).then((value) => {
          doneResolved = true;
          return value;
        }),
      }),
    });

    const result = await executeAgentTurn(harness.input);
    expect(doneResolved).toBe(true);
    expect(result.streamErr).toMatchObject({ message: "stream failed" });
    expect(result.error).toMatchObject({ message: "terminal failure" });
  });

  test("a rejected turn.done after file activity atomically seeds failed settlement instead of throwing", async () => {
    const commits: Array<{ messages: readonly AgentEventEnvelope[]; touchedFiles: readonly unknown[]; mode: string }> =
      [];
    async function* events() {
      yield envelope({
        role: "tool",
        message_type: "tool_result",
        content: {
          type: "tool_result",
          toolUseId: "write-file",
          output: { content: "created draft.md" },
          isError: false,
        },
      });
    }
    const harness = executionHarness({
      run: () => ({ events: events(), done: Promise.reject(new Error("turn cleanup rejected")) }),
      commitCompletedAssistantMessages: async (messages, touchedFiles, mode) => {
        commits.push({ messages, touchedFiles, mode });
      },
    });

    const result = await executeAgentTurn(harness.input);

    expect(commits).toEqual([{ messages: [], touchedFiles: [], mode: "failed" }]);
    expect(result.providerReplyCommitted).toBe(true);
    expect(result.error).toMatchObject({ message: "turn cleanup rejected" });
    expect(result.settlement.productOutcome).toBe("failed");
  });

  test("retries exactly once only for a stale provider session", async () => {
    const sdkSessionIds: Array<string | null> = [];
    const stale = new Error("No conversation found with session ID: old-session");
    async function* noEvents() {}
    const harness = executionHarness({
      buildTurnInput: (sdkSessionId) => {
        sdkSessionIds.push(sdkSessionId);
        return {} as RunAgentTurnInput;
      },
      run: (() => {
        let count = 0;
        return () => completedTurn(noEvents(), count++ === 0 ? stale : null);
      })(),
    });

    await executeAgentTurn(harness.input);
    expect(sdkSessionIds).toEqual(["old-session", null]);
    expect(harness.updatedProviderSessionIds).toEqual([null]);

    let nonStaleRunCount = 0;
    const nonStale = executionHarness({
      run: () => {
        nonStaleRunCount++;
        return completedTurn(noEvents(), new Error("rate limited"));
      },
    });
    await executeAgentTurn(nonStale.input);
    expect(nonStaleRunCount).toBe(1);
    expect(nonStale.updatedProviderSessionIds).toEqual([]);
  });

  describe("a provider that refused the request as too large", () => {
    // Codex 0.160's terminal error for a gateway's empty-body 413 (production
    // 2026-10-29; reproduced with the real CLI on a local stub).
    const CODEX_413 =
      "unexpected status 413 Payload Too Large: Unknown error, url: https://proxy.example.com/v1/responses";
    const CLAUDE_413 =
      "Request too large (max 32MB). Accumulated images and attachments in the conversation pushed the request over the limit. Remove older images or compact the conversation.";
    const errorRow = (message: string, subagentId: string | null = null) =>
      envelope({
        seq: 2,
        role: "system",
        message_type: "error",
        subagent_id: subagentId,
        content: { type: "error", message, recoverable: false, provider: "codex" },
      });
    function resumedTurn(events: AgentEventEnvelope[], error: Error | null): RunAgentTurnResult {
      async function* stream() {
        for (const event of events) yield event;
      }
      const result = completedTurn(stream(), error);
      return { ...result, done: result.done.then((done) => ({ ...done, providerSessionId: "old-session" })) };
    }

    test("drops the provider session once, without replaying the turn, so the next message starts fresh", async () => {
      let runs = 0;
      const harness = executionHarness({
        provider: "codex",
        run: () => {
          runs++;
          return resumedTurn([errorRow(CODEX_413)], new Error(CODEX_413));
        },
      });
      const result = await executeAgentTurn(harness.input);
      expect(runs).toBe(1);
      expect(harness.updatedProviderSessionIds).toEqual([null]);
      // Marked dropped so the worker does not write it back; the id stays for this turn's usage baseline.
      expect(result.providerSessionDropped).toBe(true);
      expect(result.providerSessionId).toBe("old-session");
      // The person reads what a new message does, once, on stored and live rows alike.
      expect(harness.persisted.map((row) => row.content.type)).toEqual(["error"]);
      for (const row of [harness.persisted[0], harness.published[0]]) {
        expect(row?.content).toMatchObject({ message: `${CODEX_413}\n\n${PROVIDER_REQUEST_TOO_LARGE_HINT}` });
      }
    });

    test("adds the hint once when the row already carries it", async () => {
      const hinted = `${CODEX_413}\n\n${PROVIDER_REQUEST_TOO_LARGE_HINT}`;
      const harness = executionHarness({ run: () => resumedTurn([errorRow(hinted)], null) });
      await executeAgentTurn(harness.input);
      expect(harness.persisted[0]?.content).toMatchObject({ message: hinted });
    });

    test("reads the provider's words from the error row when the error object carries none", async () => {
      // A personal-subscription turn's thrown error is sanitized to generic copy;
      // the row keeps the provider's terminal message.
      const harness = executionHarness({
        run: () => resumedTurn([errorRow(CLAUDE_413)], new Error("Personal provider turn failed.")),
      });
      const result = await executeAgentTurn(harness.input);
      expect(harness.updatedProviderSessionIds).toEqual([null]);
      expect(result.providerSessionDropped).toBe(true);
    });

    test("Claude CLI's copy on the thrown error alone is enough", async () => {
      const harness = executionHarness({ run: () => resumedTurn([], new Error(CLAUDE_413)) });
      await executeAgentTurn(harness.input);
      expect(harness.updatedProviderSessionIds).toEqual([null]);
    });

    test("a refusal row on a turn that still completed keeps the session", async () => {
      // e.g. a native sub-agent's refusal the provider reports without its id.
      async function* stream() {
        yield errorRow(CODEX_413);
      }
      const result = completedTurn(stream());
      const harness = executionHarness({
        run: () => ({
          ...result,
          done: result.done.then((done) => ({
            ...done,
            providerSessionId: "old-session",
            settlement: { productOutcome: "completed" } as never,
          })),
        }),
      });
      const outcome = await executeAgentTurn(harness.input);
      expect(harness.updatedProviderSessionIds).toEqual([]);
      expect(outcome.providerSessionDropped).toBe(false);
    });

    test("keeps the session for a sub-agent's refusal and for every other error", async () => {
      for (const [events, error] of [
        [[errorRow(CODEX_413, "child-agent")], new Error("Codex turn failed")],
        [[errorRow("unexpected status 429 Too Many Requests")], new Error("rate limited")],
        [[errorRow("prompt is too long: 210000 tokens > 200000 maximum")], null],
      ] as const) {
        const harness = executionHarness({ run: () => resumedTurn([...events], error) });
        const result = await executeAgentTurn(harness.input);
        expect(harness.updatedProviderSessionIds).toEqual([]);
        expect(result.providerSessionDropped).toBe(false);
        expect(result.providerSessionId).toBe("old-session");
        expect(JSON.stringify(harness.persisted)).not.toContain(PROVIDER_REQUEST_TOO_LARGE_HINT);
      }
    });
  });

  test("stale-session recovery commits one successful boundary with touched files from both attempts", async () => {
    const stale = new Error("No conversation found with session ID: old-session");
    const commits: Array<{ mode: string; paths: string[] }> = [];
    let calls = 0;
    async function* noEvents() {}
    const harness = executionHarness({
      commitCompletedAssistantMessages: async (_messages, touchedFiles, mode) => {
        commits.push({ mode, paths: touchedFiles.map((file) => file.path) });
      },
      run: () => {
        calls += 1;
        return {
          events: noEvents(),
          done: Promise.resolve({
            providerSessionId: calls === 1 ? "old-session" : "fresh-session",
            sdkSessionId: calls === 1 ? "old-session" : "fresh-session",
            error: calls === 1 ? stale : null,
            usage: null,
            budgetPaused: false,
            settlement: {
              productOutcome: calls === 1 ? "failed" : "completed",
              safetyGuardOutcome: "clear",
              providerOperational: { observed: true, runStarted: true, failureKind: null },
            },
            touchedFiles: [
              { path: calls === 1 ? "first-attempt.txt" : "second-attempt.txt", deleted: false, kind: "file" },
            ],
            turnContextTokens: null,
          }),
        } satisfies RunAgentTurnResult;
      },
    });

    const result = await executeAgentTurn(harness.input);

    expect(calls).toBe(2);
    expect(commits).toEqual([{ mode: "successful", paths: ["first-attempt.txt", "second-attempt.txt"] }]);
    expect(result.touchedFiles.map((file) => file.path)).toEqual(["first-attempt.txt", "second-attempt.txt"]);
    expect(result.error).toBeNull();
  });

  test("replaces one proven-vanished runtime and starts one fresh provider continuation", async () => {
    const sdkSessionIds: Array<string | null> = [];
    const recoveryKinds: Array<string | undefined> = [];
    const telemetry: unknown[] = [];
    async function* firstEvents() {
      yield envelope({
        role: "system",
        message_type: "lifecycle",
        content: { type: "lifecycle", status: "running" },
      });
      throw new StreamError(
        VERCEL_SANDBOX_STREAM_CLOSED_CODE,
        VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE,
        "vercel-session-1",
      );
    }
    async function* recoveredEvents() {
      yield envelope({
        role: "system",
        message_type: "lifecycle",
        content: { type: "lifecycle", status: "running" },
      });
      yield envelope({ seq: 2, content: { type: "message", role: "assistant", text: "recovered" } });
    }
    let calls = 0;
    const harness = executionHarness({
      buildTurnInput: (sdkSessionId, _seq, recovery) => {
        sdkSessionIds.push(sdkSessionId);
        recoveryKinds.push(recovery?.kind);
        return {} as RunAgentTurnInput;
      },
      run: () => completedTurn(calls++ === 0 ? firstEvents() : recoveredEvents()),
      sandboxRecovery: {
        runtime: "vercel",
        authSource: "studio",
        providerAdmissionState: async () => "absent",
        replaceVanished: async ({ providerSessionId }) => {
          expect(providerSessionId).toBe("vercel-session-1");
          return "replaced";
        },
        onTelemetry: (event) => telemetry.push(event),
      },
    });

    const result = await executeAgentTurn(harness.input);
    expect(result.error).toBeNull();
    expect(sdkSessionIds).toEqual(["old-session", null]);
    expect(recoveryKinds).toEqual([undefined, "sandbox_recovery"]);
    expect(harness.persisted.filter((event) => event.content.type === "lifecycle")).toHaveLength(1);
    expect(
      harness.persisted.some((event) => event.content.type === "message" && event.content.text === "recovered"),
    ).toBe(true);
    expect(telemetry).toEqual([
      { event: "sandbox_turn_recovery", decision: "replaced", reason: "eligible", recovery_attempt: 1 },
    ]);
  });

  test("vanished-sandbox recovery commits one successful boundary with touched files from both attempts", async () => {
    const commits: Array<{ mode: string; paths: string[] }> = [];
    let calls = 0;
    let replacements = 0;
    async function* vanishedEvents() {
      yield envelope({ role: "system", message_type: "lifecycle", content: { type: "lifecycle", status: "running" } });
      throw new StreamError(
        VERCEL_SANDBOX_STREAM_CLOSED_CODE,
        VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE,
        "vercel-session-1",
      );
    }
    async function* recoveredEvents() {}
    const harness = executionHarness({
      commitCompletedAssistantMessages: async (_messages, touchedFiles, mode) => {
        commits.push({ mode, paths: touchedFiles.map((file) => file.path) });
      },
      run: () => {
        calls += 1;
        return {
          events: calls === 1 ? vanishedEvents() : recoveredEvents(),
          done: Promise.resolve({
            providerSessionId: calls === 1 ? "vercel-session-1" : "fresh-session",
            sdkSessionId: calls === 1 ? "vercel-session-1" : "fresh-session",
            error: null,
            usage: null,
            budgetPaused: false,
            settlement: {
              productOutcome: "completed",
              safetyGuardOutcome: "clear",
              providerOperational: { observed: true, runStarted: true, failureKind: null },
            },
            touchedFiles: [
              { path: calls === 1 ? "first-attempt.txt" : "second-attempt.txt", deleted: false, kind: "file" },
            ],
            turnContextTokens: null,
          }),
        } satisfies RunAgentTurnResult;
      },
      sandboxRecovery: {
        runtime: "vercel",
        authSource: "studio",
        providerAdmissionState: async () => "absent",
        replaceVanished: async () => {
          replacements += 1;
          return "replaced";
        },
      },
    });

    const result = await executeAgentTurn(harness.input);

    expect(calls).toBe(2);
    expect(replacements).toBe(1);
    expect(commits).toEqual([{ mode: "successful", paths: ["first-attempt.txt", "second-attempt.txt"] }]);
    expect(result.touchedFiles.map((file) => file.path)).toEqual(["first-attempt.txt", "second-attempt.txt"]);
    expect(result.error).toBeNull();
  });

  test("does not replace a live sandbox after detached transport loss", async () => {
    let calls = 0;
    async function* events() {
      yield envelope({ role: "system", message_type: "lifecycle", content: { type: "lifecycle", status: "running" } });
      throw new StreamError(
        VERCEL_SANDBOX_STREAM_CLOSED_CODE,
        VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE,
        "vercel-session-1",
      );
    }
    const harness = executionHarness({
      run: () => {
        calls += 1;
        return completedTurn(events());
      },
      sandboxRecovery: {
        runtime: "vercel",
        authSource: "studio",
        providerAdmissionState: async () => "absent",
        replaceVanished: async () => "sandbox_present",
      },
    });

    await executeAgentTurn(harness.input);
    expect(calls).toBe(1);
  });

  test("blocks replay when the broker durably admitted the vanished attempt", async () => {
    let calls = 0;
    let replacements = 0;
    async function* events() {
      yield envelope({ role: "system", message_type: "lifecycle", content: { type: "lifecycle", status: "running" } });
      throw new StreamError(
        VERCEL_SANDBOX_STREAM_CLOSED_CODE,
        VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE,
        "vercel-session-1",
      );
    }
    const harness = executionHarness({
      run: () => {
        calls += 1;
        return completedTurn(events());
      },
      sandboxRecovery: {
        runtime: "vercel",
        authSource: "studio",
        providerAdmissionState: async () => "present",
        replaceVanished: async () => {
          replacements += 1;
          return "replaced";
        },
      },
    });
    await executeAgentTurn(harness.input);
    expect(calls).toBe(1);
    expect(replacements).toBe(0);
  });

  test("blocks redelivery after another worker durably claimed the one recovery", async () => {
    let calls = 0;
    const telemetry: unknown[] = [];
    async function* events() {
      yield envelope({ role: "system", message_type: "lifecycle", content: { type: "lifecycle", status: "running" } });
      throw new StreamError(
        VERCEL_SANDBOX_STREAM_CLOSED_CODE,
        VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE,
        "vercel-session-1",
      );
    }
    const harness = executionHarness({
      run: () => {
        calls += 1;
        return completedTurn(events());
      },
      sandboxRecovery: {
        runtime: "vercel",
        authSource: "studio",
        providerAdmissionState: async () => "absent",
        replaceVanished: async () => "already_claimed",
        onTelemetry: (event) => telemetry.push(event),
      },
    });

    await executeAgentTurn(harness.input);
    expect(calls).toBe(1);
    expect(telemetry).toEqual([
      { event: "sandbox_turn_recovery", decision: "blocked", reason: "retry_exhausted", recovery_attempt: 0 },
    ]);
  });

  test("fails closed when replacement or workspace restoration fails", async () => {
    for (const failure of ["replacement failed", "workspace restore failed"]) {
      let calls = 0;
      async function* events() {
        yield envelope({
          role: "system",
          message_type: "lifecycle",
          content: { type: "lifecycle", status: "running" },
        });
        throw new StreamError(
          VERCEL_SANDBOX_STREAM_CLOSED_CODE,
          VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE,
          "vercel-session-1",
        );
      }
      const harness = executionHarness({
        run: () => {
          calls += 1;
          return completedTurn(events());
        },
        sandboxRecovery: {
          runtime: "vercel",
          authSource: "studio",
          providerAdmissionState: async () => "absent",
          replaceVanished: async () => {
            throw new Error(failure);
          },
        },
      });
      const result = executeAgentTurn(harness.input);
      await expect(result).rejects.toThrow(failure);
      expect(calls).toBe(1);
    }
  });

  test("cancellation during recovery prevents replacement continuation", async () => {
    const controller = new AbortController();
    let calls = 0;
    async function* events() {
      yield envelope({ role: "system", message_type: "lifecycle", content: { type: "lifecycle", status: "running" } });
      throw new StreamError(
        VERCEL_SANDBOX_STREAM_CLOSED_CODE,
        VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE,
        "vercel-session-1",
      );
    }
    const harness = executionHarness({
      signal: controller.signal,
      run: () => {
        calls += 1;
        return completedTurn(events());
      },
      sandboxRecovery: {
        runtime: "vercel",
        authSource: "studio",
        providerAdmissionState: async () => {
          controller.abort(new DOMException("cancelled", "AbortError"));
          return "absent";
        },
        replaceVanished: async () => "replaced",
      },
    });
    await expect(executeAgentTurn(harness.input)).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toBe(1);
  });

  test("never performs a second replacement when the recovered attempt also disappears", async () => {
    let calls = 0;
    let replacements = 0;
    async function* events() {
      yield envelope({ role: "system", message_type: "lifecycle", content: { type: "lifecycle", status: "running" } });
      throw new StreamError(
        VERCEL_SANDBOX_STREAM_CLOSED_CODE,
        VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE,
        `vercel-session-${calls}`,
      );
    }
    const harness = executionHarness({
      run: () => {
        calls += 1;
        return completedTurn(events());
      },
      sandboxRecovery: {
        runtime: "vercel",
        authSource: "studio",
        providerAdmissionState: async () => "absent",
        replaceVanished: async () => {
          replacements += 1;
          return "replaced";
        },
      },
    });
    const result = await executeAgentTurn(harness.input);
    expect(calls).toBe(2);
    expect(replacements).toBe(1);
    expect(result.streamErr).toBeInstanceOf(StreamError);
  });

  test("blocks replay after any tool activity or observed usage", async () => {
    for (const mode of ["tool", "imagegen", "usage"] as const) {
      let calls = 0;
      let replacements = 0;
      async function* events() {
        if (mode === "tool" || mode === "imagegen") {
          yield envelope({
            message_type: "tool_use",
            content: {
              type: "tool_use",
              toolName: mode === "imagegen" ? "generate_image" : "Read",
              toolUseId: "tool-1",
              input: {},
            },
          });
        }
        throw new StreamError(
          VERCEL_SANDBOX_STREAM_CLOSED_CODE,
          VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE,
          "vercel-session-1",
        );
      }
      const harness = executionHarness({
        run: () => {
          calls += 1;
          const turn = completedTurn(events());
          if (mode === "usage") {
            turn.done = Promise.resolve({
              ...awaitableDone(),
              usage: { model: "claude", inputTokens: 1, outputTokens: 1 },
            });
          }
          return turn;
        },
        sandboxRecovery: {
          runtime: "vercel",
          authSource: "studio",
          providerAdmissionState: async () => "absent",
          replaceVanished: async () => {
            replacements += 1;
            return "replaced";
          },
        },
      });
      await executeAgentTurn(harness.input);
      expect(calls).toBe(1);
      expect(replacements).toBe(0);
    }
  });
});

function awaitableDone(): Awaited<RunAgentTurnResult["done"]> {
  return {
    providerSessionId: null,
    sdkSessionId: null,
    error: null,
    usage: null,
    budgetPaused: false,
    settlement: {} as never,
    touchedFiles: [],
    turnContextTokens: null,
  };
}

/**
 * Regression for the cross-layer contract that made the vanished-sandbox
 * recovery unreachable in practice.
 *
 * The pre-existing test above throws a bare `StreamError` and never emits the
 * error envelope, so it exercised neither the mirror nor the unsafe-event guard.
 * A real vanished sandbox looks like THIS: every adapter wraps the transport
 * failure in `DetachedLogStreamError` (message "...before the detached command
 * could be recovered.", not the StreamError copy the mirror compared against),
 * and `runAgentTurn` mirrors that message into a terminal error envelope. That
 * envelope was persisted, which set `unsafeRecoveryEventObserved`, so the
 * classifier answered `unsafe_event` before it could evaluate the disappearance
 * at all — no 410 ever reached replacement.
 */
describe("executeAgentTurn — a real vanished sandbox (HTTP 410) reaches replacement and replay", () => {
  /** Shape-compatible with @vercel/sandbox's APIError, as measured live. */
  function gone(status: number, sessionId = "vercel-session-410"): Error {
    return Object.assign(new Error(`Status code ${status} is not ok`), { response: { status }, sessionId });
  }
  const VANISHED_MESSAGE = `Sandbox stream was closed before the detached command could be recovered.${transportStatusSuffix(410)}`;

  function turnThatVanishes(message: string, cause: Error) {
    return async function* () {
      yield envelope({ role: "system", message_type: "lifecycle", content: { type: "lifecycle", status: "running" } });
      // What runAgentTurn actually persists for this failure.
      yield envelope({
        seq: 2,
        role: "system",
        message_type: "error",
        content: { type: "error", message, recoverable: true },
      });
      throw new DetachedLogStreamError(cause);
    };
  }

  test("replaces the vanished session and replays, without persisting the mirrored error", async () => {
    const telemetry: unknown[] = [];
    const recoveryKinds: Array<string | undefined> = [];
    let calls = 0;
    async function* recovered() {
      yield envelope({ role: "system", message_type: "lifecycle", content: { type: "lifecycle", status: "running" } });
      yield envelope({ seq: 2, content: { type: "message", role: "assistant", text: "recovered" } });
    }
    const harness = executionHarness({
      buildTurnInput: (_sdk, _seq, recovery) => {
        recoveryKinds.push(recovery?.kind);
        return {} as RunAgentTurnInput;
      },
      run: () =>
        calls++ === 0
          ? completedTurn(turnThatVanishes(VANISHED_MESSAGE, gone(410))(), new DetachedLogStreamError(gone(410)))
          : completedTurn(recovered()),
      sandboxRecovery: {
        runtime: "vercel",
        authSource: "studio",
        providerAdmissionState: async () => "absent",
        replaceVanished: async ({ providerSessionId }) => {
          // The session id the replacement needs comes off the APIError, not a StreamError.
          expect(providerSessionId).toBe("vercel-session-410");
          return "replaced";
        },
        onTelemetry: (event) => telemetry.push(event),
      },
    });

    const result = await executeAgentTurn(harness.input);

    expect(recoveryKinds).toEqual([undefined, "sandbox_recovery"]);
    expect(telemetry).toEqual([
      { event: "sandbox_turn_recovery", decision: "replaced", reason: "eligible", recovery_attempt: 1 },
    ]);
    // The mirrored error must not survive as a terminal failure row...
    expect(harness.persisted.some((e) => e.content.type === "error")).toBe(false);
    // ...and the replayed turn's work is what the user ends up with.
    expect(harness.persisted.some((e) => e.content.type === "message" && e.content.text === "recovered")).toBe(true);
    expect(result.error).toBeNull();
  });

  test("a deliberate stop (422) stays unsafe and is never replaced", async () => {
    const telemetry: Array<{ reason?: string }> = [];
    const message = `Sandbox stream was closed before the detached command could be recovered.${transportStatusSuffix(422)}`;
    const harness = executionHarness({
      run: () => completedTurn(turnThatVanishes(message, gone(422))(), new DetachedLogStreamError(gone(422))),
      sandboxRecovery: {
        runtime: "vercel",
        authSource: "studio",
        providerAdmissionState: async () => "absent",
        replaceVanished: async () => {
          throw new Error("422 must never reach replacement");
        },
        onTelemetry: (event) => telemetry.push(event as { reason?: string }),
      },
    });

    await executeAgentTurn(harness.input);

    expect(telemetry.map((t) => t.reason)).toEqual(["unsafe_event"]);
    expect(harness.persisted.some((e) => e.content.type === "error")).toBe(true);
  });
});

/**
 * The mirror matches on the message suffix alone, so it also swallows envelopes
 * for 410s that can NEVER recover: one carrying no session id
 * (`not_vanished_stream`). That is only safe because suppression leaves
 * `sawPersistedFailureEvent` false, which is exactly the condition
 * `terminal-session-settlement.ts` requires to append its own synthetic — and
 * better attributed, since it carries a `failureCause` — terminal error row.
 *
 * This pins that contract. If suppression ever starts reporting a persisted
 * failure event, the worker would skip its synthetic row and the turn really
 * would end with no terminal error for the user.
 */
describe("executeAgentTurn — a non-recoverable 410 still reports no persisted failure event", () => {
  function gone(status: number, sessionId: string): Error {
    return Object.assign(new Error(`Status code ${status} is not ok`), { response: { status }, sessionId });
  }

  function turnFailingWith(error: Error) {
    return async function* () {
      yield envelope({ role: "system", message_type: "lifecycle", content: { type: "lifecycle", status: "running" } });
      yield envelope({
        seq: 2,
        role: "system",
        message_type: "error",
        content: { type: "error", message: error.message, recoverable: true },
      });
      throw error;
    };
  }

  test.each([
    ["a 410 with no session id to replace", new DetachedLogStreamError(gone(410, ""))],
  ])("%s: no replacement, and the worker is left to synthesize the error row", async (_label, error) => {
    const telemetry: Array<{ reason?: string }> = [];
    const harness = executionHarness({
      run: () => completedTurn(turnFailingWith(error)(), error),
      sandboxRecovery: {
        runtime: "vercel",
        authSource: "studio",
        providerAdmissionState: async () => "absent",
        replaceVanished: async () => {
          throw new Error("a non-recoverable 410 must never reach replacement");
        },
        onTelemetry: (event) => telemetry.push(event as { reason?: string }),
      },
    });

    const result = await executeAgentTurn(harness.input);

    // Never replaced.
    expect(telemetry.some((t) => t.reason === "eligible")).toBe(false);
    // The mirrored envelope is suppressed...
    expect(harness.persisted.some((e) => e.content.type === "error")).toBe(false);
    // ...so the worker's synthetic-row branch must still fire.
    expect(result.sawPersistedFailureEvent).toBe(false);
    expect(result.error ?? result.streamErr).toBeInstanceOf(DetachedLogStreamError);
  });
});
