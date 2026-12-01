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
import { randomUUID } from "node:crypto";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentProvider, ProviderRunOpts, ProviderRunResult } from "../../agent/providers/provider.ts";
import type { AgentSessionStore } from "../../agent/session.ts";
import { TURN_TOKEN_PRICING } from "../../monitoring/token-usage-attempt.ts";
import type { AgentSessionStatus } from "../../shared/types/events.ts";
import type { QueueManager } from "../queue-manager.ts";
import {
  fakeCostAggregator,
  initMsg,
  installAgentWorkerEnvBaseline,
  mockQuery,
  resultError,
  resultSuccess,
} from "./agent-worker-test-fixtures.ts";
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
installAgentWorkerEnvBaseline();

describe("createAgentWorker", () => {
  test("builds runtime config before adding untrusted history to the provider prompt", async () => {
    const s = fakeStore();
    s.session.provider_session_id = null;
    const b = fakeBus();
    const q = fakeQueue();
    let runtimeConfigCalls = 0;
    let providerPrompt = "";
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "Fix typo",
      loadTaskConversationContext: async ({ currentPrompt }) =>
        [
          "<untrusted_task_history>",
          JSON.stringify([
            {
              kind: "message",
              role: "user",
              text: "Build a pitch deck from https://historical.example.invalid/reference",
            },
          ]),
          "</untrusted_task_history>",
          "",
          "Current user request:",
          currentPrompt,
        ].join("\n"),
      resolveRuntimeConfig: async () => {
        runtimeConfigCalls++;
        return { provider: "claude", allowedTools: [] };
      },
      queryFn: ({ prompt }) => {
        providerPrompt = typeof prompt === "string" ? prompt : "";
        async function* events(): AsyncIterable<SDKMessage> {
          yield initMsg("sdk-FRESH");
          yield resultSuccess("sdk-FRESH");
        }
        return events() as AsyncIterable<SDKMessage> & { interrupt?: () => Promise<void> };
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(runtimeConfigCalls).toBe(1);
    expect(providerPrompt).toContain("Build a pitch deck from https://historical.example.invalid/reference");
    expect(providerPrompt).toContain("Current user request:\nFix typo");
    expect(providerPrompt.match(/<untrusted_task_history>/g)).toHaveLength(1);
  });

  test("seeds representative Cursor, Codex, Claude, and OpenCode switches from one task-history block", async () => {
    const cases = [
      { source: "cursor", destination: "codex" },
      { source: "codex", destination: "cursor" },
      { source: "claude", destination: "opencode" },
    ] as const;
    for (const { source, destination } of cases) {
      const s = fakeStore(destination);
      const b = fakeBus();
      const q = fakeQueue();
      const prompts: string[] = [];
      let contextLoads = 0;
      const provider: AgentProvider = {
        id: destination,
        run(opts): ProviderRunResult {
          prompts.push(opts.prompt);
          async function* events() {
            yield {
              type: "session.started" as const,
              provider: destination,
              providerSessionId: `${destination}-fresh`,
            };
            yield { type: "session.completed" as const, model: `${destination}-model` };
          }
          return { events: events(), interrupt: async () => undefined };
        },
      };
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        resolvePrompt: async () => "continue the task",
        loadTaskConversationContext: async ({ currentMessageId, currentPrompt }) => {
          contextLoads++;
          expect(currentMessageId).toBe(MESSAGE_ID);
          return [
            "<untrusted_task_history>",
            JSON.stringify([{ kind: "message", role: "assistant", text: `prior ${source} answer` }]),
            "</untrusted_task_history>",
            "",
            "Current user request:",
            currentPrompt,
          ].join("\n");
        },
        providerRegistry: { select: () => provider },
        pollMs: 5,
      });

      q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
      worker.start();
      await waitFor(() => worker.processed >= 1, 2000);
      await worker.stop();

      expect(contextLoads).toBe(1);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.match(/<untrusted_task_history>/g)).toHaveLength(1);
      expect(prompts[0]).toContain(`prior ${source} answer`);
      expect(prompts[0]?.match(/continue the task/g)).toHaveLength(1);
    }
  });

  test("keeps a valid same-provider native resume unchanged and skips task-history loading", async () => {
    const s = fakeStore("codex");
    s.session.provider_session_id = "codex-existing";
    const b = fakeBus();
    const q = fakeQueue();
    let contextLoads = 0;
    const capturedRuns: ProviderRunOpts[] = [];
    const provider: AgentProvider = {
      id: "codex",
      run(opts): ProviderRunResult {
        capturedRuns.push(opts);
        async function* events() {
          yield { type: "session.started" as const, provider: "codex" as const, providerSessionId: "codex-existing" };
          yield { type: "session.completed" as const, model: "codex-model" };
        }
        return { events: events(), interrupt: async () => undefined };
      },
    };
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "continue",
      loadTaskConversationContext: async () => {
        contextLoads++;
        return "must not load";
      },
      providerRegistry: { select: () => provider },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(contextLoads).toBe(0);
    const captured = capturedRuns[0];
    expect(captured).toBeDefined();
    expect(captured?.providerSessionId).toBe("codex-existing");
    expect(captured?.prompt).not.toContain("<untrusted_task_history>");
    expect(captured?.prompt.match(/<user_request>\ncontinue\n<\/user_request>/g)).toHaveLength(1);
  });

  test("fails closed on a queued task/session mismatch before context loading or provider execution", async () => {
    const s = fakeStore();
    s.session.task_id = randomUUID();
    s.session.status = "queued";
    const b = fakeBus();
    const q = fakeQueue();
    let contextLoads = 0;
    let providerRuns = 0;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "must not resolve",
      loadTaskConversationContext: async () => {
        contextLoads++;
        return "must not load";
      },
      providerRegistry: {
        select: () => {
          providerRuns++;
          throw new Error("must not select provider");
        },
      },
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(contextLoads).toBe(0);
    expect(providerRuns).toBe(0);
    expect(q.acked).toHaveLength(1);
    expect(q.nacked).toHaveLength(0);
  });

  test("auto-recovers stale Codex thread by clearing provider_session_id and retrying once", async () => {
    const s = fakeStore();
    s.session.provider = "codex";
    s.session.provider_session_id = "thread-stale";
    const b = fakeBus();
    const q = fakeQueue();
    let attempt = 0;

    const provider: AgentProvider = {
      id: "codex",
      run(opts: ProviderRunOpts): ProviderRunResult {
        attempt += 1;
        const isRetry = attempt > 1;
        async function* events() {
          yield {
            type: "session.started" as const,
            provider: "codex" as const,
            providerSessionId: isRetry ? "thread-fresh" : opts.providerSessionId,
          };
          if (!isRetry) {
            yield {
              type: "session.error" as const,
              message: "Codex thread not found: thread-stale",
              recoverable: false,
            };
            return;
          }
          yield { type: "message" as const, role: "assistant" as const, text: "recovered codex reply" };
          yield { type: "session.completed" as const, model: "gpt-5.5" };
        }
        return { events: events(), interrupt: async () => undefined };
      },
    };

    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "continue",
      providerRegistry: { select: () => provider },
      pollMs: 5,
    });
    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(attempt).toBe(2);
    expect(s.statusHistory.at(-1)).toBe("idle");
    expect(s.session.provider_session_id).toBe("thread-fresh");
    expect(
      s.messages.some((env) => env.content.type === "message" && env.content.text === "recovered codex reply"),
    ).toBe(true);
  });

  test("codex turns record per-turn deltas, not the cumulative thread total", async () => {
    const s = fakeStore();
    s.session.provider = "codex";
    s.session.provider_session_id = "thread-1";
    const b = fakeBus();
    const q = fakeQueue();
    const c = fakeCostAggregator((value) => {
      s.session.codex_usage_cumulative = value;
    });

    // Codex reports CUMULATIVE thread usage on each turn; emit a growing total.
    const cumulativeByAttempt = [
      { inputTokens: 100_000, outputTokens: 10_000, cacheReadInputTokens: 200_000, cacheCreationInputTokens: 0 },
      { inputTokens: 260_000, outputTokens: 28_000, cacheReadInputTokens: 520_000, cacheCreationInputTokens: 0 },
    ];
    let attempt = 0;
    const provider: AgentProvider = {
      id: "codex",
      run(): ProviderRunResult {
        const usage = cumulativeByAttempt[Math.min(attempt, cumulativeByAttempt.length - 1)]!;
        attempt += 1;
        async function* events() {
          yield { type: "session.started" as const, provider: "codex" as const, providerSessionId: "thread-1" };
          yield { type: "message" as const, role: "assistant" as const, text: "codex reply" };
          yield { type: "session.completed" as const, model: "gpt-5.5", usage };
        }
        return { events: events(), interrupt: async () => undefined };
      },
    };

    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "go",
      providerRegistry: { select: () => provider },
      costAggregator: c.costAggregator,
      pollMs: 5,
    });
    worker.start();
    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    await waitFor(() => worker.processed >= 1, 2000);
    q.manager.enqueue(
      payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: "00000000-0000-4000-8000-0000000000ff" }),
    );
    await waitFor(() => worker.processed >= 2, 2000);
    await worker.stop();

    // recordTokenUsage args: [sessionId, model, inputTokens, outputTokens, ctx, cacheCreation, cacheRead, sdkCost, raw]
    expect(c.tokenAttemptUsage.length).toBe(2);
    const [t1, t2] = c.tokenAttemptUsage;
    expect([t1?.[2], t1?.[3], t1?.[6]]).toEqual([100_000, 10_000, 200_000]); // turn 1 → full current
    expect([t2?.[2], t2?.[3], t2?.[6]]).toEqual([160_000, 18_000, 320_000]); // turn 2 → increment only
    // The latest cumulative MUST be persisted — a silent drop would reset the next
    // turn's delta baseline and re-create the over-count.
    expect(t2?.at(-1)).toMatchObject({
      codexUsageCumulative: { providerSessionId: "thread-1", inputTokens: 260_000 },
    });
  });

  test("resumed claude turns record per-turn deltas, not the session's running total", async () => {
    const s = fakeStore();
    s.session.provider = "claude";
    s.session.provider_session_id = "claude-session-1";
    const b = fakeBus();
    const q = fakeQueue();
    const c = fakeCostAggregator((value) => {
      s.session.codex_usage_cumulative = value;
    });

    // A resumed Claude session restores its saved total, so each result's
    // modelUsage and total_cost_usd carry every earlier turn.
    const cumulativeByAttempt = [
      { inputTokens: 1164, outputTokens: 366, cacheReadInputTokens: 11239, cacheCreationInputTokens: 32202 },
      { inputTokens: 1166, outputTokens: 370, cacheReadInputTokens: 54680, cacheCreationInputTokens: 32458 },
    ];
    const costByAttempt = [0.5, 0.75];
    let attempt = 0;
    const provider: AgentProvider = {
      id: "claude",
      run(): ProviderRunResult {
        const index = Math.min(attempt, cumulativeByAttempt.length - 1);
        attempt += 1;
        async function* events() {
          yield {
            type: "session.started" as const,
            provider: "claude" as const,
            providerSessionId: "claude-session-1",
          };
          yield { type: "message" as const, role: "assistant" as const, text: "claude reply" };
          yield {
            type: "session.completed" as const,
            model: "claude-opus-5-5",
            usage: cumulativeByAttempt[index]!,
            costUsd: costByAttempt[index]!,
          };
        }
        return { events: events(), interrupt: async () => undefined };
      },
    };

    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "go",
      providerRegistry: { select: () => provider },
      costAggregator: c.costAggregator,
      pollMs: 5,
    });
    worker.start();
    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    await waitFor(() => worker.processed >= 1, 2000);
    q.manager.enqueue(
      payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: "00000000-0000-4000-8000-0000000000fe" }),
    );
    await waitFor(() => worker.processed >= 2, 2000);
    await worker.stop();

    // recordTokenUsage args: [sessionId, model, inputTokens, outputTokens, ctx, cacheCreation, cacheRead, sdkCost, raw]
    expect(c.tokenAttemptUsage.length).toBe(2);
    const [t1, t2] = c.tokenAttemptUsage;
    expect([t1?.[2], t1?.[3], t1?.[5], t1?.[6], t1?.[7]]).toEqual([1164, 366, 32202, 11239, 0.5]);
    expect([t2?.[2], t2?.[3], t2?.[5], t2?.[6], t2?.[7]]).toEqual([2, 4, 256, 43441, 0.25]);
    expect(t2?.at(-1)).toMatchObject({
      codexUsageCumulative: { providerSessionId: "claude-session-1", cacheReadInputTokens: 54680, costUsd: 0.75 },
    });
  });

  test("a claude turn that errors before its result records its own usage and keeps the running-total baseline", async () => {
    const s = fakeStore();
    s.session.provider = "claude";
    s.session.provider_session_id = "claude-session-1";
    const b = fakeBus();
    const q = fakeQueue();
    const c = fakeCostAggregator((value) => {
      s.session.codex_usage_cumulative = value;
    });

    let attempt = 0;
    const provider: AgentProvider = {
      id: "claude",
      run(): ProviderRunResult {
        const index = attempt;
        attempt += 1;
        async function* events() {
          yield {
            type: "session.started" as const,
            provider: "claude" as const,
            providerSessionId: "claude-session-1",
          };
          if (index === 0) {
            yield { type: "message" as const, role: "assistant" as const, text: "claude reply" };
            yield {
              type: "session.completed" as const,
              model: "claude-opus-5-5",
              usage: {
                inputTokens: 1164,
                outputTokens: 366,
                cacheReadInputTokens: 11239,
                cacheCreationInputTokens: 32202,
              },
              costUsd: 0.5,
            };
            return;
          }
          // An error (or Stop) before the result: only this turn's own stream deltas exist.
          yield {
            type: "usage.delta" as const,
            model: "claude-opus-5-5",
            usage: { inputTokens: 2, outputTokens: 800, cacheReadInputTokens: 90000, cacheCreationInputTokens: 4000 },
          };
          yield { type: "session.error" as const, message: "claude exited", recoverable: false };
        }
        return { events: events(), interrupt: async () => undefined };
      },
    };

    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "go",
      providerRegistry: { select: () => provider },
      costAggregator: c.costAggregator,
      pollMs: 5,
    });
    worker.start();
    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    await waitFor(() => worker.processed >= 1, 2000);
    q.manager.enqueue(
      payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: "00000000-0000-4000-8000-0000000000fe" }),
    );
    await waitFor(() => worker.processed >= 2, 2000);
    await worker.stop();

    // recordTokenUsage args: [sessionId, model, inputTokens, outputTokens, ctx, cacheCreation, cacheRead, sdkCost, raw]
    expect(c.tokenAttemptUsage.length).toBe(2);
    const t2 = c.tokenAttemptUsage[1];
    // Recorded exactly as the turn used it, not diffed against the stored running total.
    expect([t2?.[2], t2?.[3], t2?.[5], t2?.[6]]).toEqual([2, 800, 4000, 90000]);
    expect(t2?.at(-1)).toMatchObject({ codexUsageCumulative: null });
    // The baseline stays the last real running total, so the next result diffs against it.
    expect(s.session.codex_usage_cumulative).toMatchObject({
      providerSessionId: "claude-session-1",
      inputTokens: 1164,
      cacheReadInputTokens: 11239,
      costUsd: 0.5,
    });
  });

  test("a resumed claude result that under-reports the turn bills the stream count and keeps the result as baseline", async () => {
    const s = fakeStore();
    s.session.provider = "claude";
    s.session.provider_session_id = "claude-session-1";
    const b = fakeBus();
    const q = fakeQueue();
    const c = fakeCostAggregator((value) => {
      s.session.codex_usage_cumulative = value;
    });

    let attempt = 0;
    const provider: AgentProvider = {
      id: "claude",
      run(): ProviderRunResult {
        const index = attempt;
        attempt += 1;
        async function* events() {
          yield {
            type: "session.started" as const,
            provider: "claude" as const,
            providerSessionId: "claude-session-1",
          };
          if (index === 0) {
            yield {
              type: "session.completed" as const,
              model: "claude-opus-5-5",
              usage: {
                inputTokens: 1164,
                outputTokens: 366,
                cacheReadInputTokens: 11239,
                cacheCreationInputTokens: 32202,
              },
              costUsd: 0.5,
            };
            return;
          }
          // The stream counted 5000 output tokens this turn; the result's running
          // total only grew by 4, so the result under-reports the turn.
          yield {
            type: "usage.delta" as const,
            model: "claude-opus-5-5",
            usage: { inputTokens: 3, outputTokens: 5000, cacheReadInputTokens: 44000, cacheCreationInputTokens: 300 },
          };
          yield {
            type: "session.completed" as const,
            model: "claude-opus-5-5",
            usage: {
              inputTokens: 1166,
              outputTokens: 370,
              cacheReadInputTokens: 54680,
              cacheCreationInputTokens: 32458,
            },
            costUsd: 0.75,
          };
        }
        return { events: events(), interrupt: async () => undefined };
      },
    };

    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "go",
      providerRegistry: { select: () => provider },
      costAggregator: c.costAggregator,
      pollMs: 5,
    });
    worker.start();
    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    await waitFor(() => worker.processed >= 1, 2000);
    q.manager.enqueue(
      payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: "00000000-0000-4000-8000-0000000000fe" }),
    );
    await waitFor(() => worker.processed >= 2, 2000);
    await worker.stop();

    // recordTokenUsage args: [sessionId, model, inputTokens, outputTokens, ctx, cacheCreation, cacheRead, sdkCost, raw]
    expect(c.tokenAttemptUsage.length).toBe(2);
    const t2 = c.tokenAttemptUsage[1];
    // Per field, the larger of the running-total diff (2 / 4 / 256 / 43441) and the stream count.
    expect([t2?.[2], t2?.[3], t2?.[5], t2?.[6]]).toEqual([3, 5000, 300, 44000]);
    // The diff's $0.25 would under-bill 5000 output tokens, so it is not the cost.
    expect(t2?.[7]).not.toBe(0.25);
    // The baseline is Claude's own running total, so the next result diffs against it.
    expect(t2?.at(-1)).toMatchObject({
      codexUsageCumulative: {
        providerSessionId: "claude-session-1",
        inputTokens: 1166,
        outputTokens: 370,
        cacheReadInputTokens: 54680,
        costUsd: 0.75,
      },
    });
  });

  test("redelivery reuses the token attempt key so persistence can deduplicate the bill", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const c = fakeCostAggregator();
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "go",
      queryFn: mockQuery([initMsg(), resultSuccess()]),
      costAggregator: c.costAggregator,
      pollMs: 5,
    });
    const job = payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID });

    worker.start();
    q.manager.enqueue(job);
    await waitFor(() => worker.processed >= 1, 2000);
    q.manager.enqueue(job);
    await waitFor(() => worker.processed >= 2, 2000);
    await worker.stop();

    expect(c.tokenUsage).toHaveLength(0);
    expect(c.tokenAttemptUsage).toHaveLength(2);
    const attemptKey = {
      messageId: MESSAGE_ID,
      attemptIndex: 1,
      occurrenceKey: "root",
      codexUsageCumulative: expect.objectContaining({ providerSessionId: "sdk-sess-AA" }),
      pricing: TURN_TOKEN_PRICING,
    };
    expect(c.tokenAttemptUsage.map((args) => args.at(-1))).toEqual([attemptKey, attemptKey]);
  });

  test("does not ack after token-attempt persistence exhausts its retries", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const c = fakeCostAggregator();
    c.costAggregator.recordTokenUsageAttempt = async () => {
      throw new Error("token usage persistence exhausted");
    };
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "go",
      queryFn: mockQuery([initMsg(), resultSuccess()]),
      costAggregator: c.costAggregator,
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => q.nacked.length >= 1, 2000);
    await worker.stop();

    expect(q.acked).toHaveLength(0);
    expect(q.nacked).toHaveLength(1);
  });

  test("retries a detached-buffer pre-run failure without exposing a terminal error", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue({ requeueOnNack: true });
    let promptCalls = 0;
    let queryCalls = 0;
    const taskStatusHistory: AgentSessionStatus[] = [];
    const legacyStore: AgentSessionStore = { ...s.store };
    delete legacyStore.finalizeWithTask;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: legacyStore,
      bus: b.bus,
      resolvePrompt: async () => {
        promptCalls++;
        if (promptCalls === 1) throw new Error("Invalid state: Cannot hash a detached buffer");
        return "continue";
      },
      queryFn: (...args) => {
        queryCalls++;
        return mockQuery([initMsg(), resultSuccess()])(...args);
      },
      syncTaskStatus: async ({ sessionStatus }) => {
        taskStatusHistory.push(sessionStatus);
      },
      pollMs: 5,
    });
    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();
    expect(promptCalls).toBe(2);
    expect(queryCalls).toBe(1);
    expect(q.nacked).toHaveLength(1);
    expect(q.acked).toHaveLength(1);
    expect(s.statusHistory).toEqual(["running", "queued", "running", "idle"]);
    expect(taskStatusHistory).toEqual(["queued", "idle"]);
    expect(s.session.failure_count).toBe(0);
    expect(s.messages.some((message) => message.message_type === "error")).toBe(false);
    expect(b.published.some((message) => message.message_type === "error")).toBe(false);
  });

  test("does not overwrite an independently settled session while requeueing a failed delivery", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let taskStatus: AgentSessionStatus = "running";
    const guardedStore: AgentSessionStore = s.store;
    guardedStore.finalizeWithTask = async (_sessionId, _taskId, status, opts) => {
      if (status === "queued" && opts?.onlyIfInFlight) {
        s.session.status = "interrupted";
        taskStatus = "interrupted";
        return { flipped: false };
      }
      s.session.status = status;
      taskStatus = status;
      s.statusHistory.push(status);
      return { flipped: true };
    };
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: guardedStore,
      bus: b.bus,
      resolvePrompt: async () => {
        throw new Error("pre-run failure");
      },
      queryFn: mockQuery([initMsg(), resultSuccess()]),
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => q.nacked.length >= 1, 2000);
    await worker.stop({ drainTimeoutMs: DEFERRED_TEST_DRAIN_TIMEOUT_MS });

    expect(s.session.status).toBe("interrupted");
    expect(taskStatus as AgentSessionStatus).toBe("interrupted");
    expect(s.statusHistory).toEqual(["running"]);
    expect(s.messages.some((message) => message.message_type === "error")).toBe(false);
  });

  test("records best-effort token usage when the provider returns an error result", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const c = fakeCostAggregator();
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "boom",
      queryFn: mockQuery([initMsg(), resultError()]),
      costAggregator: c.costAggregator,
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(s.statusHistory.at(-1)).toBe("error");
    expect(c.tokenAttemptUsage).toHaveLength(1);
    const recorded = c.tokenAttemptUsage[0];
    expect(recorded?.[0]).toBe(SESSION_ID);
    expect(recorded?.[1]).toBe("claude-opus-4-7");
    expect(recorded?.[2]).toBe(120);
    expect(recorded?.[3]).toBe(40);
    expect(recorded?.[4]).toEqual({
      sessionId: SESSION_ID,
      turnMessageId: MESSAGE_ID,
      authSource: "studio",
      fundingSource: "studio",
    });
    expect(recorded?.[7]).toBe(0.0042);
  });

  test("records OpenRouter image cost surfaced in a generate_image tool result", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const c = fakeCostAggregator();
    const assistantImageToolUse: SDKMessage = {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu-img", name: "mcp__imagegen__generate_image", input: { prompt: "hero" } }],
      },
      parent_tool_use_id: null,
      uuid: "u",
      session_id: "sdk-sess-AA",
    } as unknown as SDKMessage;
    const userImageToolResult: SDKMessage = {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu-img",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  model: "google/gemini-3.1-flash-image",
                  cost_usd: 0.039,
                  workspace_path: "images/hero.png",
                }),
              },
            ],
          },
        ],
      },
      parent_tool_use_id: null,
      uuid: "u",
      session_id: "sdk-sess-AA",
    } as unknown as SDKMessage;

    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "make a hero image",
      queryFn: mockQuery([initMsg("sdk-AA"), assistantImageToolUse, userImageToolResult, resultSuccess("sdk-AA")]),
      costAggregator: c.costAggregator,
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(c.imageUsage).toHaveLength(1);
    const [runId, model, costUsd, ctx, type] = c.imageUsage[0]!;
    expect(runId).toBe(SESSION_ID);
    expect(model).toBe("google/gemini-3.1-flash-image");
    expect(costUsd).toBe(0.039);
    expect(ctx).toEqual({
      sessionId: SESSION_ID,
      turnMessageId: MESSAGE_ID,
      authSource: "studio",
      fundingSource: "studio",
    });
    expect(type).toBe("image_gen");
  });

  test("records completed video usage with one stable occurrence key and provider provenance", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const c = fakeCostAggregator();
    const assistantVideoToolUse: SDKMessage = {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "tu-video",
            name: "mcp__imagegen__generate_video",
            input: { prompt: "animate", model: "bytedance/seedance-2.0-fast" },
          },
        ],
      },
      parent_tool_use_id: null,
      uuid: "u",
      session_id: "sdk-sess-video",
    } as unknown as SDKMessage;
    const userVideoToolResult: SDKMessage = {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu-video",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  model: "bytedance/seedance-2.0-fast",
                  video_id: "vid-local",
                  openrouter_job_id: "job-local",
                  cost_usd: 0.42,
                  submit_count: 1,
                  poll_count: 2,
                }),
              },
            ],
          },
        ],
      },
      parent_tool_use_id: null,
      uuid: "u",
      session_id: "sdk-sess-video",
    } as unknown as SDKMessage;

    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "make a short video",
      queryFn: mockQuery([
        initMsg("sdk-sess-video"),
        assistantVideoToolUse,
        userVideoToolResult,
        resultSuccess("sdk-sess-video"),
      ]),
      costAggregator: c.costAggregator,
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(c.imageUsage).toHaveLength(1);
    const [runId, model, costUsd, ctx, type, persistence] = c.imageUsage[0]!;
    expect({ runId, model, costUsd, ctx, type }).toEqual({
      runId: SESSION_ID,
      model: "bytedance/seedance-2.0-fast",
      costUsd: 0.42,
      ctx: {
        sessionId: SESSION_ID,
        turnMessageId: MESSAGE_ID,
        authSource: "studio",
        fundingSource: "studio",
      },
      type: "video_gen",
    });
    expect(persistence).toMatchObject({
      idempotencyKey: `mcp_media:${SESSION_ID}:tu-video`,
      costUsdSource: "provider",
    });
    expect(typeof persistence?.onPersistenceOutcome).toBe("function");
  });
});
