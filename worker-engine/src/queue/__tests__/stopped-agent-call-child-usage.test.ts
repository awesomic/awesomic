/**
 * A child agent (an Agent Fusion participant or a `run_agent` call) that ends
 * before its provider reports usage still leaves its usage on record — through
 * the real child runner and the worker's real child-usage hooks.
 *
 * Each provider gets there its own way. Claude and OpenCode stream usage after
 * every model call, so a stopped child's finished calls are already in hand and
 * billed as its own row. Cursor reports only on its final `result` record,
 * which a stopped, paused or crashed child never prints, so Studio records one
 * $0 estimate from the child's own transcript under the child's billing key.
 * Codex reports a child's tokens only when its CLI exits; a stopped Codex child
 * writes no row here; Studio's model broker observes its requests where one
 * runs (see `reportsUsageOnlyAtTurnEnd`).
 */

import { describe, expect, test } from "bun:test";
import { createAgentCallRunner } from "@/agent/agent-call/runner.ts";
import type { NormalizedEvent } from "@/agent/providers/normalized-event.ts";
import type { AgentProvider, ProviderRunOpts } from "@/agent/providers/provider.ts";
import type { AgentProviderRegistry } from "@/agent/providers/registry.ts";
import { type CostAggregator, createCostAggregator } from "@/monitoring/cost-aggregator.ts";
import type { TokenUsageAttempt } from "@/monitoring/token-usage-attempt.ts";
import { createCursorFusionWorkerHooks } from "@/queue/cursor-fusion-worker.ts";
import type { DurableSessionBudgetGuard } from "@/queue/session-cost-guard.ts";
import type { TurnTranscriptSizes } from "@/queue/unreported-turn-usage-estimate.ts";
import type { Logger } from "@/shared/logger.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";

const SESSION_ID = "session-child-usage";
const MESSAGE_ID = "message-child-usage";
const BILLING_KEY = "fusion:message-child-usage:tag:0:codex";
const PROMPT = "Compare two layouts for the bakery landing page";

const MODEL: Record<AgentProviderId, string> = {
  claude: "claude-sonnet-5-5",
  codex: "gpt-5.5",
  opencode: "openrouter/z-ai/glm-5.2",
  cursor: "cursor/gemini-3.1-pro",
};

/** Providers whose child stream reports usage per model call. */
const STREAMS_CALL_USAGE: ReadonlySet<AgentProviderId> = new Set(["claude", "opencode"]);
const STREAMED_USAGE = { inputTokens: 1_200, outputTokens: 90 };

const log = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;

interface RecordedRow {
  messageId: string;
  occurrenceKey: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  costUsdSource: string;
  rawUsage: Record<string, unknown> | undefined;
  usageEstimate: TokenUsageAttempt["usageEstimate"];
}

function recordingCostAggregator(): { costAggregator: CostAggregator; rows: RecordedRow[] } {
  const costAggregator = createCostAggregator();
  const rows: RecordedRow[] = [];
  const record = costAggregator.recordTokenUsageAttempt.bind(costAggregator);
  costAggregator.recordTokenUsageAttempt = async (...args) => {
    const result = await record(...args);
    const [, model, inputTokens, outputTokens, , , , , rawUsage, attempt] = args;
    rows.push({
      messageId: attempt.messageId,
      occurrenceKey: attempt.occurrenceKey,
      model,
      inputTokens,
      outputTokens,
      costUsd: result.entry.cost_usd,
      costUsdSource: result.entry.cost_usd_source,
      rawUsage: rawUsage as Record<string, unknown> | undefined,
      usageEstimate: attempt.usageEstimate,
    });
    return result;
  };
  return { costAggregator, rows };
}

/** Two model calls' worth of work: a reply and a tool call, its result, then a reply. */
function workEvents(provider: AgentProviderId): NormalizedEvent[] {
  return [
    { type: "message", role: "assistant", text: "Reading the brief before I compare." },
    { type: "tool_use", toolName: "Read", toolUseId: "tu-1", input: { path: "brief.md" } },
    { type: "tool_result", toolUseId: "tu-1", output: "A landing page for a bakery.", isError: false },
    { type: "message", role: "assistant", text: "Layout A leads with the menu." },
    ...(STREAMS_CALL_USAGE.has(provider)
      ? [{ type: "usage.delta" as const, usage: STREAMED_USAGE, model: MODEL[provider] }]
      : []),
  ];
}

// `stop_after_finish`: Cursor reports its final usage, the parent stops on it, and the
// stopped adapter still delivers the completion it already read (`finalizeStopped`).
type Ending = "stop" | "crash" | "complete" | "stop_before_output" | "stop_after_finish";

/** A child provider that streams its work and then ends the way the case asks. */
function childProvider(provider: AgentProviderId, ending: Ending, reportedUsage = STREAMED_USAGE): AgentProvider {
  return {
    id: provider,
    run(opts: ProviderRunOpts) {
      let release = () => {};
      const stopped = new Promise<void>((resolve) => {
        release = resolve;
      });
      opts.abortSignal.addEventListener("abort", () => release(), { once: true });
      if (opts.abortSignal.aborted) release();
      return {
        events: (async function* () {
          yield { type: "session.started", provider, providerSessionId: `${provider}-child`, model: MODEL[provider] };
          if (ending === "stop_before_output") {
            await stopped;
            return;
          }
          for (const event of workEvents(provider)) yield event;
          if (ending === "stop") {
            await stopped;
            return;
          }
          if (ending === "crash") throw new Error("cursor-agent exited with code 1");
          // Cursor's terminal `result`: its one usage report.
          if (provider === "cursor") yield { type: "usage.delta", usage: reportedUsage, model: MODEL[provider] };
          if (ending === "stop_after_finish") await stopped;
          yield { type: "session.completed", model: MODEL[provider], usage: reportedUsage };
        })(),
        async interrupt() {
          release();
        },
      };
    },
  };
}

async function runChild(input: {
  requestedProvider: AgentProviderId;
  executedProvider: AgentProviderId;
  ending: Ending;
  reportedUsage?: { inputTokens: number; outputTokens: number };
}) {
  const { costAggregator, rows } = recordingCostAggregator();
  /** What the session budget was told this child spent, per occurrence. */
  const budgetSpend: Array<{ occurrenceId: string; usd: number }> = [];
  const state = { spentUsd: 0, budgetUsd: 10, remainingUsd: 10, paused: false };
  const budgetGuard = {
    getState: async () => state,
    bump: async () => state,
    claimEstimatedSpendOccurrence: async () => true,
    async recordEstimatedSpend(_sessionId: string, occurrenceId: string, usd: number) {
      budgetSpend.push({ occurrenceId, usd });
      return state;
    },
  } satisfies DurableSessionBudgetGuard;
  const hooks = createCursorFusionWorkerHooks({
    sessionId: SESSION_ID,
    messageId: MESSAGE_ID,
    attemptIndex: 1,
    taskProjectId: null,
    budgetGuard,
    abort() {},
    signal: new AbortController().signal,
    onPaused() {},
    rootBudgetPaused: false,
    prompt: `@${input.requestedProvider} ${PROMPT}`,
    hasVideoContext: false,
    hasImageAttachment: false,
    skillSlugs: [],
    bindingLocked: false,
    recordChildSpend() {},
    requestBudgetPauseIfNeeded() {},
    costAggregator,
    sessionCostGuardEnabled: false,
    observeAdminCost() {},
    studioUsageCtx: { sessionId: SESSION_ID, authSource: "studio", fundingSource: "studio" },
    thinProviderId: null,
    log,
  });
  const provider = childProvider(input.executedProvider, input.ending, input.reportedUsage);
  const registry: AgentProviderRegistry = { select: () => provider } as unknown as AgentProviderRegistry;
  const turn = new AbortController();
  const runner = createAgentCallRunner({
    cwd: "/tmp/stopped-child-usage",
    registry,
    abortSignal: turn.signal,
    onEvent(event) {
      // The person presses Stop: as the child starts, or once it has done its work.
      if (input.ending === "stop_before_output" && event.type === "subagent.started") turn.abort();
      if (input.ending === "stop" && event.type === "message" && event.text.startsWith("Layout A")) turn.abort();
    },
    onChildUsage: hooks.onAgentCallUsage,
    async onChildUsageDelta(usage) {
      await hooks.onAgentCallUsageDelta(usage);
      // The child's final usage pauses the parent turn just before the child's finish.
      if (input.ending === "stop_after_finish") turn.abort();
    },
    onChildUnreportedUsage: hooks.onAgentCallUnreportedUsage,
    beforeChildRun: hooks.onAgentCallBeforeExecution,
    // The Fusion route: the requested child runs on the executed provider.
    resolveChildExecutionRoute: async (route) => ({
      requestedProvider: route.requestedProvider,
      requestedModel: MODEL[input.requestedProvider],
      effectiveProvider: input.executedProvider,
      effectiveModel: MODEL[input.executedProvider],
      reason: input.executedProvider === input.requestedProvider ? "explicit_binding" : "cursor",
    }),
  });
  const result = await runner.run({
    occurrenceId: "child-1",
    billingOccurrenceKey: BILLING_KEY,
    provider: input.requestedProvider,
    prompt: PROMPT,
    mode: "read_only",
  });
  return { result, rows, budgetSpend };
}

/** The estimate's arithmetic over the child's own rows, each the JSON of what was streamed. */
function expectedCursorEstimate() {
  const size = (value: unknown) => JSON.stringify(value).length;
  const [reply, toolUse, toolResult, secondReply] = workEvents("cursor");
  const prompt = size({ type: "message", role: "user", text: PROMPT });
  // Call 1 was sent the prompt; call 2 the prompt, reply, tool call and its result.
  const input = prompt + (prompt + size(reply) + size(toolUse) + size(toolResult));
  const output = size(reply) + size(toolUse) + size(secondReply);
  return { inputTokens: Math.ceil(input / 4), outputTokens: Math.ceil(output / 4) };
}

describe("a child agent that ends before its provider reports usage", () => {
  test("cursor: a stopped Fusion child records one $0 estimate from its own transcript under its billing key", async () => {
    const { result, rows, budgetSpend } = await runChild({
      requestedProvider: "codex",
      executedProvider: "cursor",
      ending: "stop",
    });
    expect(result.status).toBe("interrupted");
    // An estimate is evidence, not spend: the session budget is never told of it.
    expect(budgetSpend).toEqual([]);
    expect(rows).toEqual([
      {
        messageId: MESSAGE_ID,
        occurrenceKey: BILLING_KEY,
        model: MODEL.cursor,
        ...expectedCursorEstimate(),
        costUsd: 0,
        costUsdSource: "local_estimate",
        rawUsage: { model_calls: 2, chars_per_token: 4 },
        usageEstimate: "unreported_turn",
      },
    ]);
  });

  test("cursor: a crashed child records the same estimate", async () => {
    const { result, rows } = await runChild({
      requestedProvider: "codex",
      executedProvider: "cursor",
      ending: "crash",
    });
    expect(result.status).toBe("failed");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      occurrenceKey: BILLING_KEY,
      ...expectedCursorEstimate(),
      costUsd: 0,
      usageEstimate: "unreported_turn",
    });
  });

  test("cursor: a child stopped before it streamed anything records nothing", async () => {
    const { result, rows } = await runChild({
      requestedProvider: "codex",
      executedProvider: "cursor",
      ending: "stop_before_output",
    });
    expect(result.status).toBe("interrupted");
    expect(rows).toEqual([]);
  });

  test("cursor: a completed child records only Cursor's own report, never an estimate", async () => {
    const reportedUsage = { inputTokens: 3_000, outputTokens: 150 };
    const { result, rows, budgetSpend } = await runChild({
      requestedProvider: "codex",
      executedProvider: "cursor",
      ending: "complete",
      reportedUsage,
    });
    expect(result.status).toBe("completed");
    expect(budgetSpend.length).toBeGreaterThan(0);
    expect(budgetSpend.every((spend) => spend.occurrenceId === BILLING_KEY && spend.usd > 0)).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ occurrenceKey: BILLING_KEY, model: MODEL.cursor, ...reportedUsage });
    expect(rows[0]?.usageEstimate).toBeUndefined();
    expect(rows[0]?.costUsd).toBeGreaterThan(0);
  });

  test("cursor: a child stopped after it finished keeps its answer and only Cursor's own report, never an estimate", async () => {
    const reportedUsage = { inputTokens: 3_000, outputTokens: 150 };
    const { result, rows } = await runChild({
      requestedProvider: "codex",
      executedProvider: "cursor",
      ending: "stop_after_finish",
      reportedUsage,
    });
    expect(result.status).toBe("completed");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ occurrenceKey: BILLING_KEY, model: MODEL.cursor, ...reportedUsage });
    expect(rows[0]?.usageEstimate).toBeUndefined();
  });

  test.each([
    "claude",
    "opencode",
  ] as const)("%s: a stopped child bills the usage its finished calls streamed, and no estimate", async (provider) => {
    const { result, rows } = await runChild({
      requestedProvider: provider,
      executedProvider: provider,
      ending: "stop",
    });
    expect(result.status).toBe("interrupted");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ occurrenceKey: BILLING_KEY, model: MODEL[provider], ...STREAMED_USAGE });
    expect(rows[0]?.usageEstimate).toBeUndefined();
  });

  test("codex: a stopped child writes no estimate (its requests are broker-observed)", async () => {
    const { result, rows } = await runChild({ requestedProvider: "codex", executedProvider: "codex", ending: "stop" });
    expect(result.status).toBe("interrupted");
    expect(rows).toEqual([]);
  });

  test("an isolated child's transcript starts with the prompt it was sent, location note included", async () => {
    const crashing = childProvider("cursor", "crash");
    let sentPrompt: string | null = null;
    const provider: AgentProvider = {
      id: "cursor",
      run(opts) {
        sentPrompt = opts.prompt;
        return crashing.run(opts);
      },
    };
    const transcripts: TurnTranscriptSizes[] = [];
    const runner = createAgentCallRunner({
      cwd: "/tmp/stopped-child-usage",
      registry: { select: () => provider } as unknown as AgentProviderRegistry,
      prepareChildWorkspace: async () => ({ cwd: "/tmp/stopped-child-usage-copy", cleanup: async () => undefined }),
      onChildUnreportedUsage: (usage) => {
        transcripts.push(usage.transcript);
      },
    });
    await runner.run({ occurrenceId: "child-1", provider: "cursor", prompt: PROMPT, isolateWorkspace: true });

    expect(sentPrompt).not.toBe(PROMPT);
    expect(sentPrompt).toEndWith(PROMPT);
    expect(transcripts).toHaveLength(1);
    expect(transcripts[0]?.rows[0]?.chars).toBe(
      JSON.stringify({ type: "message", role: "user", text: sentPrompt }).length,
    );
  });
});
