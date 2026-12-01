/**
 * A turn the user stops still leaves its token usage on record, on every provider.
 *
 * Each provider gets there its own way. OpenCode reports usage after every model
 * call, so the calls a stopped turn finished are already in hand. Claude and
 * Codex report a running total, so their next turn's delta carries the stopped
 * work — and the stopped turn itself writes nothing, or those calls would be
 * billed twice. Cursor reports only on its final record, which a stopped turn
 * never prints, so Studio records an estimate from the stored transcript at $0;
 * the resend records its own report and nothing of the stopped turn's. Kept
 * focused so this contract runs independently in the queue CI sweep.
 */

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createAgentInterruptRegistry } from "../../agent/interrupts.ts";
import type { NormalizedEvent } from "../../agent/providers/normalized-event.ts";
import type { AgentProvider } from "../../agent/providers/provider.ts";
import { type CostAggregator, createCostAggregator } from "../../monitoring/cost-aggregator.ts";
import type { TokenUsageAttempt } from "../../monitoring/token-usage-attempt.ts";
import type { AgentProviderId } from "../../shared/types/events.ts";
import type { QueueManager } from "../queue-manager.ts";
import {
  createAgentWorker,
  fakeBus,
  fakeQueue,
  fakeStore,
  installAgentWorkerTestHooks,
  payloadJob,
  SESSION_ID,
  TASK_ID,
  waitFor,
} from "./agent-worker-test-kit.ts";

installAgentWorkerTestHooks();

const MODEL: Record<AgentProviderId, string> = {
  claude: "claude-sonnet-5-5",
  codex: "gpt-5.5",
  opencode: "openrouter/z-ai/glm-5.2",
  cursor: "cursor/gemini-3.1-pro",
};

/** Providers that stream usage per model call; Codex and Cursor do not. */
const STREAMS_CALL_USAGE: ReadonlySet<AgentProviderId> = new Set(["claude", "opencode"]);

interface RecordedRow {
  messageId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  costUsdSource: string;
  rawUsage: Record<string, unknown>;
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
      model,
      inputTokens,
      outputTokens,
      costUsd: result.entry.cost_usd,
      costUsdSource: result.entry.cost_usd_source,
      rawUsage: rawUsage as Record<string, unknown>,
      usageEstimate: attempt.usageEstimate,
    });
    return result;
  };
  return { costAggregator, rows };
}

type Messages = ReturnType<typeof fakeStore>["messages"];

/** Answers the estimate's two transcript reads from the in-memory store; nothing else. */
function transcriptPool(messages: Messages) {
  return {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes("AS turn_seq")) {
        const turn = messages.find((message) => message.id === params[1]);
        return { rows: [{ turn_seq: turn ? turn.seq : null, boundary_seq: 0 }] };
      }
      if (sql.includes("char_length(content::text) AS chars")) {
        return {
          rows: messages
            .filter((message) => message.seq >= Number(params[1]) && message.subagent_id === null)
            .sort((a, b) => a.seq - b.seq)
            .map((message) => ({
              seq: message.seq,
              role: message.role,
              message_type: message.message_type,
              chars: JSON.stringify(message.content).length,
            })),
        };
      }
      return { rows: [] };
    },
  } as never;
}

function userMessage(messages: Messages, id: string, text: string): void {
  messages.push({
    id,
    session_id: SESSION_ID,
    seq: messages.reduce((max, message) => Math.max(max, message.seq), 0) + 1,
    role: "user",
    message_type: "message",
    content: { type: "message", role: "user", text },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  } as Messages[number]);
}

/** One model call's worth of work: a reply, a tool call and its result. */
function workEvents(provider: AgentProviderId): NormalizedEvent[] {
  return [
    { type: "message", role: "assistant", text: "Reading the brief before I write the page." },
    { type: "tool_use", toolName: "Read", toolUseId: "tu-1", input: { path: "brief.md" } },
    { type: "tool_result", toolUseId: "tu-1", output: "A landing page for a bakery.", isError: false },
    { type: "message", role: "assistant", text: "Writing index.html now." },
    ...(STREAMS_CALL_USAGE.has(provider)
      ? [{ type: "usage.delta" as const, usage: { inputTokens: 1_200, outputTokens: 90 }, model: MODEL[provider] }]
      : []),
  ];
}

async function runTurns(
  provider: AgentProviderId,
  turns: ReadonlyArray<{
    stop: boolean;
    /** A last streamed usage report before the turn completes. */
    finalUsage?: { inputTokens: number; outputTokens: number };
    /** The terminal result's own usage (Claude: the session's running total). */
    resultUsage?: { inputTokens: number; outputTokens: number };
  }>,
) {
  const s = fakeStore(provider);
  const q = fakeQueue();
  const interruptRegistry = createAgentInterruptRegistry();
  const { costAggregator, rows } = recordingCostAggregator();
  let current = 0;
  let streamed = false;
  const agent: AgentProvider = {
    id: provider,
    run(opts) {
      const turn = turns[current];
      if (!turn) throw new Error("unexpected provider run");
      let release = () => {};
      const stopped = new Promise<void>((resolve) => {
        release = resolve;
      });
      opts.abortSignal.addEventListener("abort", () => release(), { once: true });
      return {
        events: (async function* () {
          yield { type: "session.started", provider, providerSessionId: `${provider}-thread`, model: MODEL[provider] };
          for (const event of workEvents(provider)) yield event;
          if (turn.stop) {
            streamed = true;
            await stopped;
            return;
          }
          if (turn.finalUsage) yield { type: "usage.delta", usage: turn.finalUsage, model: MODEL[provider] };
          yield {
            type: "session.completed",
            model: MODEL[provider],
            ...(turn.resultUsage ? { usage: turn.resultUsage } : {}),
          };
        })(),
        async interrupt() {
          release();
        },
      };
    },
  };
  const worker = createAgentWorker({
    queue: q.manager as unknown as QueueManager,
    store: s.store,
    bus: fakeBus().bus,
    pool: transcriptPool(s.messages),
    interruptRegistry,
    costAggregator,
    resolvePrompt: async () => "Build the bakery landing page",
    providerRegistry: { select: () => agent },
    pollMs: 5,
  });
  const turnIds: string[] = [];
  worker.start();
  try {
    for (const [index, turn] of turns.entries()) {
      current = index;
      streamed = false;
      const turnId = randomUUID();
      turnIds.push(turnId);
      userMessage(s.messages, turnId, "Build the bakery landing page");
      // Sending a message re-queues a stopped chat, as the post route does.
      s.session.status = "queued";
      q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: turnId }));
      if (turn.stop) {
        await waitFor(() => streamed, 15_000);
        expect(interruptRegistry.interrupt(SESSION_ID)).toBe(true);
      }
      await waitFor(() => worker.processed >= index + 1, 15_000);
    }
  } finally {
    await worker.stop();
  }
  return { rows, turnIds, statusHistory: s.statusHistory };
}

describe("a stopped turn records its usage on every provider", () => {
  test("opencode: the stopped turn keeps the usage its finished calls reported", async () => {
    const { rows, turnIds, statusHistory } = await runTurns("opencode", [{ stop: true }]);
    expect(statusHistory.at(-1)).toBe("interrupted");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ messageId: turnIds[0], inputTokens: 1_200, outputTokens: 90 });
    expect(rows[0]?.usageEstimate).toBeUndefined();
  }, 60_000);

  test("claude: the resumed turn's running total bills the stopped turn's calls exactly once", async () => {
    // The stopped turn streamed 1,200/90; the resumed turn's own call streams
    // 800/60, and its result is the session's running total of both.
    const runningTotal = { inputTokens: 2_000, outputTokens: 150 };
    const { rows, turnIds, statusHistory } = await runTurns("claude", [
      { stop: true },
      { stop: false, finalUsage: { inputTokens: 800, outputTokens: 60 }, resultUsage: runningTotal },
    ]);
    expect(statusHistory).toContain("interrupted");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ messageId: turnIds[1], ...runningTotal });
  }, 60_000);

  test("codex: the next turn's running total carries the stopped turn's work", async () => {
    const runningTotal = { inputTokens: 5_000, outputTokens: 400 };
    const { rows, turnIds, statusHistory } = await runTurns("codex", [
      { stop: true },
      { stop: false, finalUsage: runningTotal },
    ]);
    expect(statusHistory).toContain("interrupted");
    expect(rows).toHaveLength(1);
    // No stored total yet: the whole running total, the stopped turn's tokens
    // included, is billed on the next turn.
    expect(rows[0]).toMatchObject({ messageId: turnIds[1], ...runningTotal });
  }, 60_000);

  test("cursor: the stopped turn records a $0 transcript estimate, and the resend records only its own report", async () => {
    const resendUsage = { inputTokens: 3_000, outputTokens: 150 };
    const { rows, turnIds, statusHistory } = await runTurns("cursor", [
      { stop: true },
      { stop: false, finalUsage: resendUsage },
    ]);
    expect(statusHistory).toContain("interrupted");
    expect(rows).toHaveLength(2);
    const [stopped, resend] = rows;
    expect(stopped).toMatchObject({
      messageId: turnIds[0],
      model: MODEL.cursor,
      costUsd: 0,
      costUsdSource: "local_estimate",
      usageEstimate: "unreported_turn",
      rawUsage: { model_calls: 2 },
    });
    expect(stopped?.inputTokens).toBeGreaterThan(0);
    expect(stopped?.outputTokens).toBeGreaterThan(0);
    // Cursor reports per turn, so the resend's row is exactly its own report.
    expect(resend).toMatchObject({ messageId: turnIds[1], ...resendUsage });
    expect(resend?.usageEstimate).toBeUndefined();
    expect(resend?.costUsd).toBeGreaterThan(0);
  }, 60_000);
});
