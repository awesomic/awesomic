/**
 * `run_agent` through the real turn loop: the loop serves the tool while its
 * root runs, the child streams into the parent's transcript as a sub-agent, and
 * the child's writes in the shared tree land in the parent turn's file manifest
 * (which drives the end-of-turn project sync) — never its deletions.
 */

import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, FileWritePayload } from "@/shared/types/events.ts";
import { runAgentTurn } from "../../loop.ts";
import type { NormalizedEvent } from "../../providers/normalized-event.ts";
import type { AgentProvider, ProviderRunOpts } from "../../providers/provider.ts";
import { TOOL_STOPPED_RESULT } from "../../turn-unfinished-tools.ts";
import type { WorkspaceWatcher } from "../../workspace.ts";
import type { RunAgentOutcome } from "../contract.ts";
import { createRunAgentCaller, createRunAgentTurnRegistry } from "../cross-worker.ts";
import { createRunAgentTurnUsage } from "../turn-host.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000001";
const TURN_ID = "00000000-0000-4000-8000-0000000000aa";

function provider(id: AgentProvider["id"], events: (opts: ProviderRunOpts) => AsyncIterable<NormalizedEvent>) {
  return {
    id,
    run(opts: ProviderRunOpts) {
      return { events: events(opts), interrupt: async () => undefined };
    },
  } satisfies AgentProvider;
}

const noWatcher = (_cwd: string, _onFileWrite: (e: FileWritePayload) => void): WorkspaceWatcher => ({
  async stop() {},
});

import { runToAnswer } from "./run-to-answer.ts";

describe("run_agent in a live turn", () => {
  test("the root calls a codex sub-agent; its shared-tree writes join the parent turn's files", async () => {
    const registry = createRunAgentTurnRegistry();
    // The caller a stdio server or the broker would use: it finds this process's live turn.
    const caller = createRunAgentCaller({
      registry,
      publisher: { publish: async () => 0 } as never,
      openBlockingClient: () => {
        throw new Error("the owning process never goes through Redis");
      },
    });
    const childRuns: ProviderRunOpts[] = [];
    const child = provider("codex", (opts) => {
      childRuns.push(opts);
      return (async function* () {
        yield { type: "session.started", provider: "codex", model: "gpt-6.1-sol" } as NormalizedEvent;
        yield { type: "file_write", path: "site/page.html", size: 5, mimeType: "text/html", deletedAt: null };
        yield {
          type: "file_write",
          path: "site/old.html",
          size: 0,
          mimeType: "text/html",
          deletedAt: "2026-10-24T00:00:00.000Z",
        };
        yield { type: "message", role: "assistant", text: "Writing the page now." };
        yield { type: "message", role: "assistant", text: "Page written." };
        yield { type: "session.completed", model: "gpt-6.1-sol" };
      })();
    });
    let toolOutcome: RunAgentOutcome | null = null;
    const root = provider("claude", (opts) =>
      (async function* () {
        yield { type: "session.started", provider: "claude", providerSessionId: "root" } as NormalizedEvent;
        yield {
          type: "tool_use",
          toolName: "mcp__agents__run_agent",
          toolUseId: "call-1",
          input: { agent: "codex", prompt: "write the page" },
        };
        toolOutcome = await runToAnswer(
          (call, signal) => caller.call({ sessionId: SESSION_ID, turnMessageId: TURN_ID }, call, signal),
          { prompt: "write the page", agent: "codex", isolated: false },
          opts.abortSignal,
        );
        yield { type: "tool_result", toolUseId: "call-1", output: JSON.stringify(toolOutcome), isError: false };
        yield { type: "session.completed" };
      })(),
    );
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      turnMessageId: TURN_ID,
      sdkSessionId: null,
      cwd: "/tmp/run-agent-project",
      prompt: "build it with codex",
      abortSignal: new AbortController().signal,
      provider: root,
      agentProviderRegistry: {
        select: (id) => {
          if (id !== "codex") throw new Error(`unexpected provider ${id}`);
          return child;
        },
      },
      watcherFactory: noWatcher,
      runAgentHost: {
        registry,
        usage: createRunAgentTurnUsage(),
        resolveRoute: async (request) => ({
          ok: true,
          route: { provider: request.agent ?? "claude", model: "gpt-6.1-sol", effort: null },
        }),
      },
    });
    const envelopes: AgentEventEnvelope[] = [];
    for await (const env of turn.events) envelopes.push(env);
    const done = await turn.done;

    expect(done.error).toBeNull();
    expect(toolOutcome as RunAgentOutcome | null).toEqual({
      ok: true,
      result: {
        status: "completed",
        agent_id: expect.any(String),
        text: "Writing the page now.\n\nPage written.",
        provider: "codex",
        model: "gpt-6.1-sol",
        files_changed: ["site/page.html", "site/old.html"],
        starts_left: 7,
      },
    });
    expect(childRuns[0]?.cwd).toBe("/tmp/run-agent-project");
    expect(done.touchedFiles).toEqual([{ path: "site/page.html", deleted: false }]);
    const subAgent = envelopes.filter((env) => env.message_type === "sub_agent").map((env) => env.content);
    expect(subAgent.map((content) => (content as { kind: string }).kind)).toEqual(["started", "completed"]);
    expect(subAgent[0]).toMatchObject({ agentName: "Codex", model: "gpt-6.1-sol" });
    // The child's final answer is posted into the chat as its own reply, under its model (its logo), after its card ends.
    const chatReplies = envelopes.filter(
      (env) => env.message_type === "message" && env.role === "assistant" && env.subagent_id === null,
    );
    expect(chatReplies.map((env) => env.content)).toEqual([
      {
        type: "message",
        role: "assistant",
        text: "Page written.",
        model: "gpt-6.1-sol",
        runAgentReply: { occurrenceId: expect.any(String), provider: "codex" },
      },
    ]);
    const completedAt = envelopes.findIndex(
      (env) => env.message_type === "sub_agent" && (env.content as { kind: string }).kind === "completed",
    );
    expect(envelopes.indexOf(chatReplies[0] as AgentEventEnvelope)).toBeGreaterThan(completedAt);
    // The turn stopped serving the tool when it ended.
    expect(registry.get(TURN_ID)).toBeUndefined();
  });

  test("a child still running when the root ends is stopped and settles before the turn is done", async () => {
    const registry = createRunAgentTurnRegistry();
    const caller = createRunAgentCaller({
      registry,
      publisher: { publish: async () => 0 } as never,
      openBlockingClient: () => {
        throw new Error("unused");
      },
    });
    let childSettled = false;
    let childStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      childStarted = resolve;
    });
    const child = provider("codex", (opts) =>
      (async function* () {
        childStarted();
        await new Promise<void>((resolve) =>
          opts.abortSignal.addEventListener("abort", () => resolve(), { once: true }),
        );
        childSettled = true;
        // Stopped before it finished: a stopped run reports no completion.
        yield* [] as NormalizedEvent[];
      })(),
    );
    let pending: Promise<RunAgentOutcome> | null = null;
    const root = provider("claude", () =>
      (async function* () {
        yield { type: "session.started", provider: "claude", providerSessionId: "root" } as NormalizedEvent;
        // The root fires a sub-agent and ends without waiting for it (a crash looks the same).
        pending = runToAnswer(
          (call, signal) => caller.call({ sessionId: SESSION_ID, turnMessageId: TURN_ID }, call, signal),
          { prompt: "long job", agent: "codex", isolated: false },
        );
        await started;
        yield { type: "session.completed" };
      })(),
    );
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      turnMessageId: TURN_ID,
      sdkSessionId: null,
      cwd: "/tmp/run-agent-project",
      prompt: "go",
      abortSignal: new AbortController().signal,
      provider: root,
      agentProviderRegistry: { select: () => child },
      watcherFactory: noWatcher,
      runAgentHost: {
        registry,
        usage: createRunAgentTurnUsage(),
        resolveRoute: async () => ({ ok: true, route: { provider: "codex", model: "gpt-6.1-sol", effort: null } }),
      },
    });
    const envelopes: AgentEventEnvelope[] = [];
    for await (const env of turn.events) envelopes.push(env);
    await turn.done;
    expect(childSettled).toBe(true);
    // The child's terminal "Stopped" event is part of the saved transcript, not dropped at turn end.
    const subAgent = envelopes.filter((env) => env.message_type === "sub_agent").map((env) => env.content);
    expect(subAgent.map((content) => (content as { kind: string }).kind)).toEqual(["started", "errored"]);
    expect(subAgent[1]).toMatchObject({ failureCause: "Stopped" });
    const outcome = await (pending as Promise<RunAgentOutcome> | null);
    expect(outcome?.ok && outcome.result.status).toBe("interrupted");
    expect(registry.get(TURN_ID)).toBeUndefined();
  });

  test("Stop with run_agent in flight saves the child's Stopped event, then settles the call", async () => {
    const registry = createRunAgentTurnRegistry();
    const caller = createRunAgentCaller({
      registry,
      publisher: { publish: async () => 0 } as never,
      openBlockingClient: () => {
        throw new Error("unused");
      },
    });
    const stop = new AbortController();
    const child = provider("codex", (opts) =>
      (async function* () {
        yield { type: "session.started", provider: "codex", model: "gpt-6.1-sol" } as NormalizedEvent;
        stop.abort();
        if (!opts.abortSignal.aborted) {
          await new Promise<void>((resolve) =>
            opts.abortSignal.addEventListener("abort", () => resolve(), { once: true }),
          );
        }
        yield { type: "session.error", message: "Codex ended this turn without a final response." } as NormalizedEvent;
      })(),
    );
    const root = provider("claude", (opts) =>
      (async function* () {
        yield {
          type: "tool_use",
          toolName: "mcp__agents__run_agent",
          toolUseId: "call-1",
          input: { agent: "codex", prompt: "x" },
        } as NormalizedEvent;
        await caller.call(
          { sessionId: SESSION_ID, turnMessageId: TURN_ID },
          { prompt: "x", agent: "codex", isolated: false },
          opts.abortSignal,
        );
      })(),
    );
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      turnMessageId: TURN_ID,
      sdkSessionId: null,
      cwd: "/tmp/run-agent-project",
      prompt: "go",
      abortSignal: stop.signal,
      provider: root,
      agentProviderRegistry: { select: () => child },
      watcherFactory: noWatcher,
      runAgentHost: {
        registry,
        usage: createRunAgentTurnUsage(),
        resolveRoute: async () => ({ ok: true, route: { provider: "codex", model: "gpt-6.1-sol", effort: null } }),
      },
    });
    const envelopes: AgentEventEnvelope[] = [];
    for await (const env of turn.events) envelopes.push(env);
    await turn.done;
    const kinds = envelopes
      .filter((env) => env.message_type === "sub_agent" || env.message_type === "tool_result")
      .map((env) =>
        env.message_type === "sub_agent"
          ? `sub_agent:${(env.content as { kind: string }).kind}`
          : `tool_result:${(env.content as { toolUseId: string }).toolUseId}`,
      );
    expect(kinds).toEqual(["sub_agent:started", "sub_agent:errored", "tool_result:call-1"]);
    expect(
      envelopes.find((env) => env.message_type === "sub_agent" && (env.content as { kind: string }).kind === "errored")
        ?.content,
    ).toMatchObject({
      failureCause: "Stopped",
    });
  });

  test("Stop settles a stopped child's own in-flight tool call too, once each", async () => {
    const registry = createRunAgentTurnRegistry();
    const caller = createRunAgentCaller({
      registry,
      publisher: { publish: async () => 0 } as never,
      openBlockingClient: () => {
        throw new Error("unused");
      },
    });
    const stop = new AbortController();
    const child = provider("codex", (opts) =>
      (async function* () {
        yield { type: "session.started", provider: "codex", model: "gpt-6.1-sol" } as NormalizedEvent;
        yield { type: "tool_use", toolName: "Bash", toolUseId: "child-bash", input: { command: "sleep 600" } };
        stop.abort();
        if (!opts.abortSignal.aborted) {
          await new Promise<void>((resolve) =>
            opts.abortSignal.addEventListener("abort", () => resolve(), { once: true }),
          );
        }
        yield { type: "session.error", message: "Codex ended this turn without a final response." } as NormalizedEvent;
      })(),
    );
    const root = provider("claude", (opts) =>
      (async function* () {
        yield {
          type: "tool_use",
          toolName: "mcp__agents__run_agent",
          toolUseId: "call-1",
          input: { agent: "codex", prompt: "x" },
        } as NormalizedEvent;
        await caller.call(
          { sessionId: SESSION_ID, turnMessageId: TURN_ID },
          { prompt: "x", agent: "codex", isolated: false },
          opts.abortSignal,
        );
      })(),
    );
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      turnMessageId: TURN_ID,
      sdkSessionId: null,
      cwd: "/tmp/run-agent-project",
      prompt: "go",
      abortSignal: stop.signal,
      provider: root,
      agentProviderRegistry: { select: () => child },
      watcherFactory: noWatcher,
      runAgentHost: {
        registry,
        usage: createRunAgentTurnUsage(),
        resolveRoute: async () => ({ ok: true, route: { provider: "codex", model: "gpt-6.1-sol", effort: null } }),
      },
    });
    const envelopes: AgentEventEnvelope[] = [];
    for await (const env of turn.events) envelopes.push(env);
    await turn.done;
    const results = envelopes
      .filter((env) => env.message_type === "tool_result")
      .map((env) => env.content as { toolUseId: string; output: unknown; isError: boolean });
    expect(results.map((result) => result.toolUseId).sort()).toEqual(["call-1", "child-bash"]);
    expect(results.find((result) => result.toolUseId === "child-bash")).toMatchObject({
      output: TOOL_STOPPED_RESULT,
      isError: true,
    });
    const childResult = envelopes.find(
      (env) => env.message_type === "tool_result" && (env.content as { toolUseId: string }).toolUseId === "child-bash",
    );
    const childToolUse = envelopes.find(
      (env) => env.message_type === "tool_use" && (env.content as { toolUseId: string }).toolUseId === "child-bash",
    );
    expect(childResult?.parent_id).toBe(childToolUse?.id ?? "missing");
    expect(
      envelopes.find((env) => env.message_type === "sub_agent" && (env.content as { kind: string }).kind === "errored")
        ?.content,
    ).toMatchObject({ failureCause: "Stopped" });
  });

  test("a pause stops the running child, cancels the queued one, bills what ran, and ends the turn", async () => {
    const registry = createRunAgentTurnRegistry();
    const caller = createRunAgentCaller({
      registry,
      publisher: { publish: async () => 0 } as never,
      openBlockingClient: () => {
        throw new Error("unused");
      },
    });
    const pause = new AbortController();
    let childRuns = 0;
    const billed: Array<{ occurrenceId: string; inputTokens?: number }> = [];
    const child = provider("codex", (opts) =>
      (async function* () {
        childRuns += 1;
        yield { type: "session.started", provider: "codex", model: "gpt-6.1-sol" } as NormalizedEvent;
        // The budget pause lands while this child runs and the second one waits for the shared folder.
        setTimeout(() => pause.abort("agent_budget_pause"), 5);
        await new Promise<void>((resolve) =>
          opts.abortSignal.addEventListener("abort", () => resolve(), { once: true }),
        );
        yield {
          type: "session.error",
          message: "Codex ended this turn without a final response.",
          usage: { inputTokens: 120, outputTokens: 30 },
          costUsd: 0.01,
        } as NormalizedEvent;
      })(),
    );
    const root = provider("claude", (opts) =>
      (async function* () {
        for (const id of ["call-1", "call-2"]) {
          yield {
            type: "tool_use",
            toolName: "mcp__agents__run_agent",
            toolUseId: id,
            input: { agent: "codex", prompt: id },
          } as NormalizedEvent;
        }
        await Promise.all(
          ["call-1", "call-2"].map((id) =>
            runToAnswer(
              (call, signal) => caller.call({ sessionId: SESSION_ID, turnMessageId: TURN_ID }, call, signal),
              { prompt: id, agent: "codex", isolated: false },
              opts.abortSignal,
            ),
          ),
        );
      })(),
    );
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      turnMessageId: TURN_ID,
      sdkSessionId: null,
      cwd: "/tmp/run-agent-project",
      prompt: "go",
      abortSignal: pause.signal,
      provider: root,
      agentProviderRegistry: { select: () => child },
      watcherFactory: noWatcher,
      onAgentCallUsage: (usage) => {
        billed.push({ occurrenceId: usage.occurrenceId, inputTokens: usage.inputTokens });
      },
      runAgentHost: {
        registry,
        usage: createRunAgentTurnUsage(),
        resolveRoute: async () => ({ ok: true, route: { provider: "codex", model: "gpt-6.1-sol", effort: null } }),
      },
    });
    const envelopes: AgentEventEnvelope[] = [];
    for await (const env of turn.events) envelopes.push(env);
    await turn.done;
    // Only the first child ever ran; the queued one started nothing and costs nothing.
    expect(childRuns).toBe(1);
    expect(billed).toHaveLength(1);
    expect(billed[0]?.inputTokens).toBe(120);
    const results = envelopes
      .filter((env) => env.message_type === "tool_result")
      .map((env) => (env.content as { toolUseId: string }).toolUseId)
      .sort();
    expect(results).toEqual(["call-1", "call-2"]);
    const subAgent = envelopes
      .filter((env) => env.message_type === "sub_agent")
      .map((env) => env.content as { kind: string; subagentId: string; failureCause?: string });
    const ran = subAgent.find((event) => event.kind === "started")?.subagentId;
    const lifecycle = (ofTheOneThatRan: boolean) =>
      subAgent
        .filter((event) => (event.subagentId === ran) === ofTheOneThatRan)
        .map((event) => `${event.kind}:${event.failureCause ?? ""}`);
    expect(lifecycle(true)).toEqual(["started:", "errored:Stopped"]);
    // The queued one never ran, yet it leaves the same visible Stopped, not nothing.
    expect(lifecycle(false)).toEqual(["errored:Stopped"]);
  });
});
