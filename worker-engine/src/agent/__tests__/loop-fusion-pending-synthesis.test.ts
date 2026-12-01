/**
 * Agent Fusion results that settle while the turn is being stopped (#2181).
 *
 * A budget pause, a Stop, or a failure can land between the Fusion fan-out and
 * the parent provider launch. The children are paid and done by then, so the
 * turn keeps their proposals as one chat reply, and the chat's next parent run
 * — Continue on the check-in card, or the next message — combines them without
 * running the children again.
 *
 * Driven through the real `runAgentTurn` with scripted child and root providers.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_TURN_ABORT_REASONS, abortAgentTurn } from "../../queue/agent-turn-abort-disposition.ts";
import type { AgentEventEnvelope } from "../../shared/types/events.ts";
import { readPendingFusionSynthesis } from "../agent-call/fusion-pending-synthesis.ts";

/** The saved synthesis prompt a reply carries, or null. */
function savedPrompt(content: AgentEventEnvelope["content"] | undefined): string | null {
  return content?.type === "message" ? (readPendingFusionSynthesis(content)?.prompt ?? null) : null;
}

import { runAgentTurn } from "../loop.ts";
import { createClaudeEventMapState, mapClaudeMessage } from "../providers/claude/event-mapper.ts";
import type { NormalizedEvent } from "../providers/normalized-event.ts";
import type { AgentProvider, ProviderRunOpts, ProviderRunResult } from "../providers/provider.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000181";

let taskCwd = "";

beforeEach(async () => {
  taskCwd = await mkdtemp(join(tmpdir(), "somic-loop-fusion-pending-"));
});
afterEach(async () => {
  await rm(taskCwd, { recursive: true, force: true });
});

function scriptedProvider(
  id: AgentProvider["id"],
  handler: (opts: ProviderRunOpts) => AsyncIterable<NormalizedEvent>,
): AgentProvider {
  return {
    id,
    run(opts: ProviderRunOpts): ProviderRunResult {
      return {
        events: handler(opts),
        async interrupt() {
          opts.abortSignal.dispatchEvent(new Event("abort"));
        },
      };
    },
  };
}

function registryOf(providers: Partial<Record<AgentProvider["id"], AgentProvider>>) {
  return {
    select(id: AgentProvider["id"]): AgentProvider {
      const provider = providers[id];
      if (!provider) throw new Error(`missing provider ${id}`);
      return provider;
    },
  };
}

function untilAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

const noWatcher = () => ({ async stop() {} });

const EARLIER_PANEL = {
  prompt: "User request:\nthe pricing page\n\n### Proposal A\nStatus: completed\nOutput:\nearlier grid proposal",
  panel: [{ tag: "codex" as const }],
  teamModelAllowlist: null,
};

function oneProposal() {
  return registryOf({
    codex: scriptedProvider("codex", () =>
      (async function* () {
        yield { type: "message", role: "assistant", text: "a proposal" } as NormalizedEvent;
        yield { type: "session.completed" } as NormalizedEvent;
      })(),
    ),
  });
}

async function drain(stream: AsyncGenerator<AgentEventEnvelope>): Promise<AgentEventEnvelope[]> {
  const out: AgentEventEnvelope[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

/** Root replies the turn posted into the chat (not a child's own messages). */
function rootReplies(events: readonly AgentEventEnvelope[]): AgentEventEnvelope[] {
  return events.filter(
    (event) =>
      event.role === "assistant" &&
      event.message_type === "message" &&
      event.subagent_id === null &&
      event.parent_id === null,
  );
}

function recordingRoot(prompts: string[]) {
  return scriptedProvider("claude", (opts) => {
    prompts.push(opts.prompt);
    return (async function* () {
      yield { type: "session.started", provider: "claude", providerSessionId: "root-session" } as NormalizedEvent;
      yield { type: "message", role: "assistant", text: "combined answer" } as NormalizedEvent;
      yield { type: "session.completed" } as NormalizedEvent;
    })();
  });
}

/**
 * Two proposers. The first finishes, and its saved spend exhausts the turn's
 * budget — the worker pauses the turn from that usage callback
 * (`queue/cursor-fusion-worker.ts` onAgentCallUsage -> requestBudgetPauseIfNeeded
 * -> turnSpend.onExhausted) while the second is still running.
 */
function budgetPausedPanel(turn: AbortController) {
  return {
    turnMessageId: "00000000-0000-4000-8000-000000000182",
    onAgentCallUsage: () => abortAgentTurn(turn, AGENT_TURN_ABORT_REASONS.BudgetPause),
    agentProviderRegistry: registryOf({
      codex: scriptedProvider("codex", () =>
        (async function* () {
          yield {
            type: "message",
            role: "assistant",
            text: "Proposal from the first agent: use a grid.",
          } as NormalizedEvent;
          yield {
            type: "session.completed",
            usage: { inputTokens: 10, outputTokens: 5 },
            costUsd: 4,
          } as NormalizedEvent;
        })(),
      ),
      claude: scriptedProvider("claude", (opts) =>
        (async function* () {
          await untilAborted(opts.abortSignal);
          yield* [];
        })(),
      ),
    }),
  };
}

describe("Agent Fusion results that settle while the turn stops", () => {
  test("a budget pause during the fan-out keeps the finished proposal as the turn's reply instead of dropping it", async () => {
    const turnController = new AbortController();
    const rootPrompts: string[] = [];
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "@codex @claude design the pricing page",
      abortSignal: turnController.signal,
      provider: recordingRoot(rootPrompts),
      ...budgetPausedPanel(turnController),
      watcherFactory: noWatcher,
    });

    const events = await drain(turn.events);
    await turn.done;

    // The parent never ran: the pause landed before its launch.
    expect(rootPrompts).toHaveLength(0);
    const replies = rootReplies(events);
    expect(replies).toHaveLength(1);
    const reply = replies[0];
    if (reply?.content.type !== "message") throw new Error("expected a message reply");
    expect(reply.content.text).toContain("1 of 2 agents finished");
    const pending = savedPrompt(reply.content);
    expect(pending).toContain("Proposal from the first agent: use a grid.");
    expect(pending).toContain("design the pricing page");
    // The judge-facing synthesis prompt stays anonymized.
    expect(pending).not.toMatch(/\b(codex|claude)\b/i);
  });

  test("Continue after the pause integrates the saved proposals in the parent and runs no child again", async () => {
    const pausedController = new AbortController();
    const paused = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "@codex @claude design the pricing page",
      abortSignal: pausedController.signal,
      provider: recordingRoot([]),
      ...budgetPausedPanel(pausedController),
      watcherFactory: noWatcher,
    });
    const pausedReply = rootReplies(await drain(paused.events))[0];
    await paused.done;
    if (pausedReply?.content.type !== "message") throw new Error("expected the paused turn's reply");
    const saved = readPendingFusionSynthesis(pausedReply.content);
    expect(saved).not.toBeNull();
    const pendingFusionSynthesis = saved ? { ...saved, teamModelAllowlist: null } : null;

    let childRuns = 0;
    let deliveries = 0;
    const rootPrompts: string[] = [];
    const continued = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: "root-session",
      cwd: taskCwd,
      prompt: "The user answered your pending question.\n\nSelected: Continue",
      pendingFusionSynthesis,
      onSavedFusionPanelDelivered: async () => {
        deliveries++;
      },
      abortSignal: new AbortController().signal,
      provider: recordingRoot(rootPrompts),
      agentProviderRegistry: registryOf({
        codex: scriptedProvider("codex", () => {
          childRuns++;
          return (async function* () {})();
        }),
        claude: scriptedProvider("claude", () => {
          childRuns++;
          return (async function* () {})();
        }),
      }),
      watcherFactory: noWatcher,
    });
    const events = await drain(continued.events);
    expect((await continued.done).error).toBeNull();

    expect(childRuns).toBe(0);
    expect(rootPrompts).toHaveLength(1);
    const rootPrompt = rootPrompts[0] ?? "";
    expect(rootPrompt).toContain("Proposal from the first agent: use a grid.");
    expect(rootPrompt).toContain("Agent Fusion results from the leading @tags");
    expect(rootPrompt.indexOf("Selected: Continue")).toBeLessThan(rootPrompt.indexOf("<saved_agent_fusion_proposals>"));
    // The parent received them, so the worker clears them: they are combined once.
    expect(deliveries).toBe(1);
    // The parent's own answer is the turn's reply.
    const replies = rootReplies(events);
    expect(replies.map((reply) => (reply.content.type === "message" ? reply.content.text : ""))).toEqual([
      "combined answer",
    ]);
    expect(
      replies.every((reply) => reply.content.type !== "message" || readPendingFusionSynthesis(reply.content) === null),
    ).toBe(true);
  });

  describe("the synthesizer a saved panel asks for", () => {
    /** A paused turn whose one proposer ran on Opus while the chat's parent is on Haiku. */
    async function pausedOpusPanel() {
      const controller = new AbortController();
      const paused = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: null,
        cwd: taskCwd,
        model: "claude-haiku-5-5",
        prompt: "@claude Opus 5 which caching strategy should the billing worker use",
        abortSignal: controller.signal,
        provider: recordingRoot([]),
        turnMessageId: "00000000-0000-4000-8000-000000000184",
        onAgentCallUsage: () => abortAgentTurn(controller, AGENT_TURN_ABORT_REASONS.BudgetPause),
        agentProviderRegistry: registryOf({
          claude: scriptedProvider("claude", () =>
            (async function* () {
              yield { type: "message", role: "assistant", text: "Proposal: cache per invoice." } as NormalizedEvent;
              yield {
                type: "session.completed",
                usage: { inputTokens: 10, outputTokens: 5 },
                costUsd: 4,
              } as NormalizedEvent;
            })(),
          ),
        }),
        watcherFactory: noWatcher,
      });
      const reply = rootReplies(await drain(paused.events))[0];
      await paused.done;
      const saved = reply?.content.type === "message" ? readPendingFusionSynthesis(reply.content) : null;
      if (!saved) throw new Error("expected the paused turn to save its panel");
      expect(saved.panel).toEqual([{ tag: "claude", model: "claude-opus-5-5" }]);
      return saved;
    }

    async function continueWith(
      saved: NonNullable<ReturnType<typeof readPendingFusionSynthesis>>,
      options: { teamModelAllowlist?: readonly string[] | null; personalSubscription?: boolean } = {},
    ) {
      const runs: Array<{ model?: string; reasoningEffort?: string }> = [];
      let childRuns = 0;
      let deliveries = 0;
      const root = scriptedProvider("claude", (opts) => {
        runs.push({ model: opts.model, reasoningEffort: opts.reasoningEffort });
        return (async function* () {
          yield { type: "message", role: "assistant", text: "combined answer" } as NormalizedEvent;
          yield { type: "session.completed" } as NormalizedEvent;
        })();
      });
      const turn = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: "root-session",
        cwd: taskCwd,
        model: "claude-haiku-5-5",
        prompt: "The user answered your pending question.\n\nSelected: Continue",
        pendingFusionSynthesis: { ...saved, teamModelAllowlist: options.teamModelAllowlist ?? null },
        onSavedFusionPanelDelivered: async () => {
          deliveries++;
        },
        abortSignal: new AbortController().signal,
        provider: root,
        agentProviderRegistry: registryOf({
          claude: scriptedProvider("claude", () => {
            childRuns++;
            return (async function* () {})();
          }),
        }),
        watcherFactory: noWatcher,
        ...(options.personalSubscription
          ? {
              providerAuthSource: "user_subscription" as const,
              prepareProviderExecution: async () => ({
                providerAuth: {
                  source: "user_subscription" as const,
                  provider: "claude" as const,
                  providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-secret-marker" },
                  redactionValues: ["synthetic-secret-marker"],
                },
              }),
            }
          : {}),
      });
      const events = await drain(turn.events);
      const done = await turn.done;
      return { runs, childRuns, deliveries, events, done };
    }

    test("Continue on Studio's account raises the parent to the panel's tier, as the original turn would have", async () => {
      const { runs, childRuns, deliveries } = await continueWith(await pausedOpusPanel());
      expect(childRuns).toBe(0);
      expect(runs).toEqual([{ model: "claude-opus-5-5", reasoningEffort: "high" }]);
      expect(deliveries).toBe(1);
    });

    test("Continue on the person's own subscription keeps the model they picked", async () => {
      const { runs, childRuns } = await continueWith(await pausedOpusPanel(), { personalSubscription: true });
      expect(childRuns).toBe(0);
      expect(runs.map((run) => run.model)).toEqual(["claude-haiku-5-5"]);
    });

    test("an upgrade the team's allowlist refuses leaves the parent on what its door admitted, and still combines once", async () => {
      const { runs, childRuns, deliveries, done } = await continueWith(await pausedOpusPanel(), {
        teamModelAllowlist: ["claude-haiku-5-5"],
      });
      expect(done.error).toBeNull();
      expect(childRuns).toBe(0);
      // Refusing would refuse every later turn of the chat: the panel stays saved until combined.
      expect(runs.map((run) => run.model)).toEqual(["claude-haiku-5-5"]);
      expect(deliveries).toBe(1);
    });
  });

  describe("a pause tripped by a proposer's own streamed usage", () => {
    /**
     * Cursor maps its terminal record to a `usage.delta` and then
     * `session.completed` (providers/cursor/event-mapper.ts). The worker's
     * delta callback can exhaust the budget on that usage and abort the turn
     * between the two, after the whole answer arrived.
     */
    function soleProposer(turn: AbortController, completes: boolean) {
      return {
        turnMessageId: "00000000-0000-4000-8000-000000000185",
        onAgentCallUsageDelta: () => abortAgentTurn(turn, AGENT_TURN_ABORT_REASONS.BudgetPause),
        // A Fusion child routed onto Cursor; the ordering below is what the real
        // Cursor adapter yields around a stop (cursor/__tests__/adapter-*.test.ts, #2181).
        agentProviderRegistry: registryOf({
          codex: scriptedProvider("cursor", (opts) =>
            (async function* () {
              yield { type: "message", role: "assistant", text: "Proposal: a two-column grid." } as NormalizedEvent;
              yield { type: "usage.delta", usage: { inputTokens: 900, outputTokens: 300 } } as NormalizedEvent;
              if (completes) {
                yield { type: "session.completed" } as NormalizedEvent;
                return;
              }
              // A genuinely partial answer: the run is stopped before it finishes.
              await untilAborted(opts.abortSignal);
            })(),
          ),
        }),
      };
    }

    test("an answer that arrived complete is kept, and Continue combines it without running the agent again", async () => {
      const pausedController = new AbortController();
      const paused = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: null,
        cwd: taskCwd,
        prompt: "@codex design the pricing page",
        abortSignal: pausedController.signal,
        provider: recordingRoot([]),
        ...soleProposer(pausedController, true),
        watcherFactory: noWatcher,
      });
      const pausedEvents = await drain(paused.events);
      await paused.done;
      expect(pausedController.signal.reason).toBe(AGENT_TURN_ABORT_REASONS.BudgetPause);
      const reply = rootReplies(pausedEvents)[0];
      expect(reply?.content.type === "message" ? reply.content.text : "").toContain("1 of 1 agent finished");
      const saved = reply?.content.type === "message" ? readPendingFusionSynthesis(reply.content) : null;
      if (!saved) throw new Error("expected the completed proposal to be saved");
      expect(saved.prompt).toContain("Status: completed");

      let childRuns = 0;
      const rootPrompts: string[] = [];
      const continued = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: "root-session",
        cwd: taskCwd,
        prompt: "The user answered your pending question.\n\nSelected: Continue",
        pendingFusionSynthesis: { ...saved, teamModelAllowlist: null },
        abortSignal: new AbortController().signal,
        provider: recordingRoot(rootPrompts),
        agentProviderRegistry: registryOf({
          codex: scriptedProvider("codex", () => {
            childRuns++;
            return (async function* () {})();
          }),
        }),
        watcherFactory: noWatcher,
      });
      await drain(continued.events);
      expect((await continued.done).error).toBeNull();
      expect(childRuns).toBe(0);
      expect(rootPrompts[0]).toContain("Proposal: a two-column grid.");
    });

    test("an answer the pause cut off before it finished is not kept as a proposal", async () => {
      const controller = new AbortController();
      const turn = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: null,
        cwd: taskCwd,
        prompt: "@codex design the pricing page",
        abortSignal: controller.signal,
        provider: recordingRoot([]),
        ...soleProposer(controller, false),
        watcherFactory: noWatcher,
      });
      const events = await drain(turn.events);
      await turn.done;
      expect(controller.signal.reason).toBe(AGENT_TURN_ABORT_REASONS.BudgetPause);
      expect(rootReplies(events)).toHaveLength(0);
    });
  });

  test("a Stop that lands before any proposal finished leaves no saved panel", async () => {
    const turnController = new AbortController();
    const rootPrompts: string[] = [];
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "@codex design the pricing page",
      abortSignal: turnController.signal,
      provider: recordingRoot(rootPrompts),
      agentProviderRegistry: registryOf({
        codex: scriptedProvider("codex", (opts) =>
          (async function* () {
            abortAgentTurn(turnController, AGENT_TURN_ABORT_REASONS.UserStop);
            await untilAborted(opts.abortSignal);
            yield* [];
          })(),
        ),
      }),
      watcherFactory: noWatcher,
    });
    const events = await drain(turn.events);
    await turn.done;
    expect(rootPrompts).toHaveLength(0);
    expect(rootReplies(events)).toHaveLength(0);
  });

  test("a parent that ran the synthesis leaves nothing pending", async () => {
    const rootPrompts: string[] = [];
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "@codex design the pricing page",
      abortSignal: new AbortController().signal,
      provider: recordingRoot(rootPrompts),
      agentProviderRegistry: registryOf({
        codex: scriptedProvider("codex", () =>
          (async function* () {
            yield { type: "message", role: "assistant", text: "a proposal" } as NormalizedEvent;
            yield { type: "session.completed" } as NormalizedEvent;
          })(),
        ),
      }),
      watcherFactory: noWatcher,
    });
    const events = await drain(turn.events);
    expect((await turn.done).error).toBeNull();
    expect(rootPrompts).toHaveLength(1);
    expect(
      rootReplies(events).every(
        (reply) => reply.content.type !== "message" || readPendingFusionSynthesis(reply.content) === null,
      ),
    ).toBe(true);
  });

  test("a saved panel stopped again before the parent runs stays saved, and the new panel is saved beside it", async () => {
    const turnController = new AbortController();
    let deliveries = 0;
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "@codex @claude now the checkout page",
      pendingFusionSynthesis: EARLIER_PANEL,
      onSavedFusionPanelDelivered: async () => {
        deliveries++;
      },
      abortSignal: turnController.signal,
      provider: recordingRoot([]),
      ...budgetPausedPanel(turnController),
      watcherFactory: noWatcher,
    });
    const reply = rootReplies(await drain(turn.events))[0];
    await turn.done;
    if (reply?.content.type !== "message") throw new Error("expected a reply");
    const pending = savedPrompt(reply.content) ?? "";
    expect(pending).toContain("Proposal from the first agent: use a grid.");
    expect(pending).toContain("now the checkout page");
    // The earlier reply keeps its own panel: no parent received it, so nothing clears it.
    expect(pending).not.toContain("earlier grid proposal");
    expect(deliveries).toBe(0);
  });

  test("a saved panel survives a later turn that is stopped before its parent runs, without a panel of its own", async () => {
    const turnController = new AbortController();
    abortAgentTurn(turnController, AGENT_TURN_ABORT_REASONS.UserStop);
    let deliveries = 0;
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: "root-session",
      cwd: taskCwd,
      prompt: "keep going",
      pendingFusionSynthesis: EARLIER_PANEL,
      onSavedFusionPanelDelivered: async () => {
        deliveries++;
      },
      abortSignal: turnController.signal,
      provider: recordingRoot([]),
      watcherFactory: noWatcher,
    });
    const replies = rootReplies(await drain(turn.events));
    await turn.done;
    expect(replies).toHaveLength(0);
    expect(deliveries).toBe(0);
  });

  test("a Stop after a proposal finished stays a stop and keeps the finished proposal", async () => {
    const turnController = new AbortController();
    const rootPrompts: string[] = [];
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "@codex @claude design the pricing page",
      abortSignal: turnController.signal,
      provider: recordingRoot(rootPrompts),
      turnMessageId: "00000000-0000-4000-8000-000000000183",
      onAgentCallUsage: () => abortAgentTurn(turnController, AGENT_TURN_ABORT_REASONS.UserStop),
      agentProviderRegistry: budgetPausedPanel(turnController).agentProviderRegistry,
      watcherFactory: noWatcher,
    });
    const events = await drain(turn.events);
    const done = await turn.done;
    expect(done.error).toBeNull();
    expect(rootPrompts).toHaveLength(0);
    expect(events.some((event) => event.message_type === "error")).toBe(false);
    const replies = rootReplies(events);
    expect(replies).toHaveLength(1);
    expect(savedPrompt(replies[0]?.content)).toContain("Proposal from the first agent: use a grid.");
  });

  test("a failure after the fan-out shows its error and still keeps the finished proposal", async () => {
    const rootPrompts: string[] = [];
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "@codex design the pricing page",
      abortSignal: new AbortController().signal,
      provider: recordingRoot(rootPrompts),
      agentProviderRegistry: oneProposal(),
      prepareProviderExecution: async () => {
        throw new Error("credential materialization failed");
      },
      watcherFactory: noWatcher,
    });
    const events = await drain(turn.events);
    expect((await turn.done).error?.message).toContain("credential materialization failed");
    expect(rootPrompts).toHaveLength(0);
    const errorAt = events.findIndex((event) => event.message_type === "error");
    const replyAt = events.findIndex((event) => rootReplies([event]).length === 1);
    expect(errorAt).toBeGreaterThanOrEqual(0);
    expect(replyAt).toBeGreaterThan(errorAt);
    const reply = events[replyAt];
    expect(savedPrompt(reply?.content)).toContain("a proposal");
  });

  test("an adapter that refuses the launch synchronously never received the panel, so it is kept", async () => {
    let deliveries = 0;
    const refusing: AgentProvider = {
      id: "claude",
      run() {
        throw new Error("filesystem confinement unavailable");
      },
    };
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: "root-session",
      cwd: taskCwd,
      prompt: "@codex design the pricing page",
      pendingFusionSynthesis: EARLIER_PANEL,
      onSavedFusionPanelDelivered: async () => {
        deliveries++;
      },
      abortSignal: new AbortController().signal,
      provider: refusing,
      agentProviderRegistry: oneProposal(),
      watcherFactory: noWatcher,
    });
    const events = await drain(turn.events);
    await turn.done;
    expect(deliveries).toBe(0);
    const reply = rootReplies(events)[0];
    expect(savedPrompt(reply?.content)).toContain("a proposal");
  });

  test("a launch that fails before the parent model answers keeps the saved and the new panel", async () => {
    let deliveries = 0;
    const failingRoot = scriptedProvider("claude", () =>
      (async function* () {
        yield { type: "session.started", provider: "claude", providerSessionId: "root-session" } as NormalizedEvent;
        throw new Error("You have hit your usage limit");
      })(),
    );
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: "root-session",
      cwd: taskCwd,
      prompt: "@codex design the pricing page",
      pendingFusionSynthesis: EARLIER_PANEL,
      onSavedFusionPanelDelivered: async () => {
        deliveries++;
      },
      abortSignal: new AbortController().signal,
      provider: failingRoot,
      agentProviderRegistry: oneProposal(),
      watcherFactory: noWatcher,
    });
    const events = await drain(turn.events);
    await turn.done;
    expect(deliveries).toBe(0);
    const reply = rootReplies(events)[0];
    expect(savedPrompt(reply?.content)).toContain("a proposal");
  });

  test("a Claude usage limit hit before any inference keeps the saved and the new panel", async () => {
    // What Claude Code streams when its first call fails: a fabricated notice
    // with zero-token usage, then the failed result (loop-provider-limit.test.ts).
    const state = createClaudeEventMapState();
    const limitEvents = [
      ...mapClaudeMessage(
        {
          type: "assistant",
          parent_tool_use_id: null,
          uuid: "api-error-notice",
          session_id: "s",
          error: "rate_limit",
          message: {
            id: "msg-api-error",
            model: "<synthetic>",
            content: [{ type: "text", text: "You've hit your session limit" }],
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        } as never,
        state,
      ),
      ...mapClaudeMessage(
        {
          type: "result",
          subtype: "success",
          is_error: true,
          result: "You've hit your session limit",
          session_id: "s",
        } as never,
        state,
      ),
    ];
    let deliveries = 0;
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: "root-session",
      cwd: taskCwd,
      prompt: "@codex design the pricing page",
      pendingFusionSynthesis: EARLIER_PANEL,
      onSavedFusionPanelDelivered: async () => {
        deliveries++;
      },
      abortSignal: new AbortController().signal,
      provider: scriptedProvider("claude", () =>
        (async function* () {
          yield* limitEvents;
        })(),
      ),
      agentProviderRegistry: oneProposal(),
      watcherFactory: noWatcher,
    });
    const events = await drain(turn.events);
    await turn.done;
    expect(deliveries).toBe(0);
    const reply = rootReplies(events).find(
      (event) => event.content.type === "message" && readPendingFusionSynthesis(event.content) !== null,
    );
    expect(savedPrompt(reply?.content)).toContain("a proposal");
  });

  test("a fresh session keeps Studio's preamble and history first, then the saved proposals", async () => {
    const freshInputs: string[] = [];
    const rootPrompts: string[] = [];
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "PREAMBLE\n\nSelected: Continue",
      pendingFusionSynthesis: EARLIER_PANEL,
      loadFreshProviderPrompt: async (currentPrompt) => {
        freshInputs.push(currentPrompt);
        return `<history>\n${currentPrompt}`;
      },
      abortSignal: new AbortController().signal,
      provider: recordingRoot(rootPrompts),
      watcherFactory: noWatcher,
    });
    await drain(turn.events);
    expect((await turn.done).error).toBeNull();
    // The worker's preamble split sees exactly the composed prompt it built.
    expect(freshInputs).toEqual(["PREAMBLE\n\nSelected: Continue"]);
    const rootPrompt = rootPrompts[0] ?? "";
    expect(rootPrompt.indexOf("<history>\nPREAMBLE")).toBeGreaterThanOrEqual(0);
    expect(rootPrompt.indexOf("<history>")).toBeLessThan(rootPrompt.indexOf("earlier grid proposal"));
  });

  test("a resumed dropped run is not handed the panel again, but its fresh fallback is", async () => {
    const resumed: string[] = [];
    let fallback = "";
    const cursorRoot = scriptedProvider("cursor", (opts) => {
      resumed.push(opts.prompt);
      return (async function* () {
        fallback = (await opts.loadResumeFallbackPrompt?.()) ?? "";
        yield { type: "message", role: "assistant", text: "carried on" } as NormalizedEvent;
        yield { type: "session.completed" } as NormalizedEvent;
      })();
    });
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: "root-session",
      cwd: taskCwd,
      prompt: "Carry on.",
      continuesDroppedRun: true,
      pendingFusionSynthesis: EARLIER_PANEL,
      abortSignal: new AbortController().signal,
      provider: cursorRoot,
      watcherFactory: noWatcher,
    });
    await drain(turn.events);
    expect((await turn.done).error).toBeNull();
    expect(resumed[0]).not.toContain("earlier grid proposal");
    expect(fallback).toContain("earlier grid proposal");
  });
});
