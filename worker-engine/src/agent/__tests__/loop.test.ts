/**
 * agent/loop.ts — runAgentTurn integration tests with injected fakes.
 *
 * Real SDK + real watcher are exercised in the e2e suite. Here we focus
 * on the merge logic:
 *   * SDK messages map to envelopes via events.ts and are yielded in
 *     order.
 *   * Watcher file_write events interleave with SDK events through the
 *     shared queue (no events dropped).
 *   * sdkSessionId is captured from system/init and result messages.
 *   * `done` Promise reports the SDK error (if any) so the caller can
 *     flip session status.
 *   * Aborting via AbortSignal triggers stream.interrupt() and stops
 *     the watcher.
 *
 * A turn writes provider state under its cwd, so every test gets its own
 * `mkdtemp` root under TMPDIR instead of a fixed /tmp path a shared CI runner
 * may already own (its umask is 0077).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { DEFAULT_MODEL_BY_PROVIDER } from "@/agent/default-models.ts";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import { ProviderSubscriptionErrorCode } from "../../integrations/provider-subscription-contract.ts";
import {
  AGENT_LIFECYCLE_EVENT_THREAD_RECOVERED,
  AGENT_MESSAGE_DELTA_EVENT,
  type AgentEventEnvelope,
  type AgentMessageDeltaEnvelope,
  type FileWritePayload,
  type ProviderInitSummary,
} from "../../shared/types/events.ts";
import { CHILD_LOCATION_NOTE_HEADING } from "../agent-call/child-location-note.ts";
import { FUSION_PROPOSER_LENSES, MAX_FUSION_PARTICIPANTS } from "../agent-call/fusion-synthesis.ts";
import type { AgentCallChildUnreportedUsage, AgentCallChildUsage } from "../agent-call/runner.ts";
import { createAgentExternalEventRegistry } from "../event-registry.ts";
import { buildWorkspacePrompt, type QueryFn, runAgentTurn } from "../loop.ts";
import type { PromptAttachment } from "../prompt-attachments.ts";
import { ProviderSubscriptionTurnError } from "../provider-auth/errors.ts";
import { createClaudeEventMapState, mapClaudeMessage } from "../providers/claude/event-mapper.ts";
import type { NormalizedEvent } from "../providers/normalized-event.ts";
import type { AgentProvider, ProviderRunOpts, ProviderRunResult } from "../providers/provider.ts";
import { STUDIO_COMMUNICATION_PROMPT } from "../studio-voice-prompt.ts";
import { createTurnTimingMarks, TURN_TIMING_FIELD_NAMES } from "../turn-timing.ts";
import type { WorkspaceWatcher } from "../workspace.ts";
import { DRIVE_GIT_WORKTREE_RULE, SHARED_GIT_WORKTREE_RULE } from "../workspace-prompt.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000001";

let taskCwd = "";

beforeEach(async () => {
  taskCwd = await mkdtemp(join(tmpdir(), "somic-loop-turn-"));
});
afterEach(async () => {
  await rm(taskCwd, { recursive: true, force: true });
});

function fakeWatcher(): {
  factory: (cwd: string, onFileWrite: (e: FileWritePayload) => void) => WorkspaceWatcher;
  emit: (path: string, size?: number, deletedAt?: string | null) => void;
  stops: number;
} {
  let onFile: ((e: FileWritePayload) => void) | null = null;
  let stops = 0;
  const factory: ReturnType<typeof fakeWatcher>["factory"] = (_cwd, cb) => {
    onFile = cb;
    return {
      async stop() {
        stops++;
        onFile = null;
      },
    };
  };
  return {
    factory,
    emit(path, size = 100, deletedAt = null) {
      onFile?.({ type: "file_write", path, size, mimeType: "text/html", deletedAt });
    },
    get stops() {
      return stops;
    },
  };
}

function deferredWatcher(): {
  factory: (cwd: string, onFileWrite: (e: FileWritePayload) => void) => WorkspaceWatcher;
  stopStarted: Promise<void>;
  releaseStop: () => void;
  stops: number;
} {
  let stops = 0;
  let signalStopStarted: () => void = () => undefined;
  const stopStarted = new Promise<void>((resolve) => {
    signalStopStarted = resolve;
  });
  let releaseStop: () => void = () => undefined;
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  return {
    factory: () => ({
      async stop() {
        stops++;
        signalStopStarted();
        await stopGate;
      },
    }),
    stopStarted,
    releaseStop,
    get stops() {
      return stops;
    },
  };
}

async function expectDoneToAwaitWatcherStop(
  turn: ReturnType<typeof runAgentTurn>,
  startClosingEvents: () => Promise<unknown>,
  watcher: ReturnType<typeof deferredWatcher>,
): Promise<void> {
  let closePromise: Promise<unknown> | null = null;
  try {
    closePromise = startClosingEvents();
    await watcher.stopStarted;
    let doneSettled = false;
    void turn.done.then(() => {
      doneSettled = true;
    });
    await Promise.resolve();

    expect(doneSettled).toBe(false);
    expect(watcher.stops).toBe(1);
  } finally {
    watcher.releaseStop();
  }
  await closePromise;
  await turn.done;
  expect(watcher.stops).toBe(1);
}

function fakeQuery(
  messages: SDKMessage[],
  opts: { throwAfter?: number } = {},
): {
  queryFn: QueryFn;
  interrupted: boolean;
  prompts: unknown[];
} {
  const state: { interrupted: boolean; prompts: unknown[] } = { interrupted: false, prompts: [] };
  const queryFn: QueryFn = (params) => {
    state.prompts.push(params.prompt);
    async function* gen(): AsyncIterable<SDKMessage> {
      for (let i = 0; i < messages.length; i++) {
        if (state.interrupted) return;
        const message = messages[i];
        if (!message) continue;
        yield message;
        if (opts.throwAfter !== undefined && i + 1 === opts.throwAfter) {
          throw new Error("sdk explode");
        }
      }
    }
    const it = gen() as AsyncIterable<SDKMessage> & { interrupt?: () => Promise<void> };
    it.interrupt = async () => {
      state.interrupted = true;
    };
    return it;
  };
  return {
    queryFn,
    get interrupted() {
      return state.interrupted;
    },
    get prompts() {
      return state.prompts;
    },
  };
}

function fakeProvider(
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

function fakeProviderRegistry(providers: Partial<Record<AgentProvider["id"], AgentProvider>>) {
  return {
    select(id: AgentProvider["id"]): AgentProvider {
      const provider = providers[id];
      if (!provider) throw new Error(`missing provider ${id}`);
      return provider;
    },
  };
}

async function* normalizedEvents(items: readonly NormalizedEvent[]): AsyncIterable<NormalizedEvent> {
  for (const item of items) yield item;
}

function initMsg(sessionId = "sdk-sess-abc"): SDKMessage {
  return {
    type: "system",
    subtype: "init",
    agents: [],
    apiKeySource: "user",
    claude_code_version: "2.1.140",
    cwd: "/tmp",
    tools: [],
    mcp_servers: [],
    model: "claude-opus-4-7",
    permissionMode: "default",
    slash_commands: [],
    output_style: "default",
    skills: [],
    plugins: [],
    uuid: "u",
    session_id: sessionId,
  } as unknown as SDKMessage;
}

function assistantText(text: string): SDKMessage {
  return {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text }] },
    parent_tool_use_id: null,
    uuid: "u",
    session_id: "sdk-sess-abc",
  } as unknown as SDKMessage;
}

function assistantTextWithUsage(text: string, usage: Record<string, number>): SDKMessage {
  return {
    type: "assistant",
    message: { role: "assistant", model: "claude-opus-4-7", content: [{ type: "text", text }], usage },
    parent_tool_use_id: null,
    uuid: "u",
    session_id: "sdk-sess-abc",
  } as unknown as SDKMessage;
}

function resultSuccess(
  sessionId = "sdk-sess-abc",
  usage: Record<string, number> = {
    input_tokens: 100,
    output_tokens: 25,
    cache_creation_input_tokens: 10,
    cache_read_input_tokens: 50,
  },
): SDKMessage {
  return {
    type: "result",
    subtype: "success",
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: false,
    num_turns: 1,
    result: "ok",
    session_id: sessionId,
    total_cost_usd: 0,
    usage: usage as never,
    uuid: "u",
  } as unknown as SDKMessage;
}

function taskStarted(taskId: string, subagentType: string): SDKMessage {
  return {
    type: "system",
    subtype: "task_started",
    task_id: taskId,
    description: `run ${subagentType}`,
    subagent_type: subagentType,
    session_id: "sdk-sess-abc",
    uuid: "u",
  } as unknown as SDKMessage;
}

function taskCompleted(taskId: string, toolUses: number): SDKMessage {
  return {
    type: "system",
    subtype: "task_notification",
    task_id: taskId,
    status: "completed",
    output_file: "out",
    summary: "done",
    usage: { total_tokens: 10, tool_uses: toolUses, duration_ms: 5 },
    session_id: "sdk-sess-abc",
    uuid: "u",
  } as unknown as SDKMessage;
}

async function drain(stream: AsyncGenerator<AgentEventEnvelope>): Promise<AgentEventEnvelope[]> {
  const out: AgentEventEnvelope[] = [];
  for await (const e of stream) out.push(e);
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("runAgentTurn", () => {
  let restoreLogLevel: () => void;
  beforeEach(() => {
    restoreLogLevel = overrideLogLevelForTest("warn");
  });
  afterEach(() => restoreLogLevel());

  test("attaches provider init metadata only to the existing first-session running lifecycle", async () => {
    const w = fakeWatcher();
    const providerInit: ProviderInitSummary = {
      provider: "claude",
      model: "claude-opus-4-8",
      claude_code_version: "2.1.198",
      tool_count: 2,
      tool_names: ["Read", "Write"],
      mcp_server_count: 1,
      mcp_server_names: ["browser"],
    };
    const provider = fakeProvider("claude", () =>
      normalizedEvents([
        {
          type: "session.started",
          provider: "claude",
          providerSessionId: "sdk-init",
          model: "claude-opus-4-8",
          providerInit,
        },
        { type: "session.completed" },
      ]),
    );

    const firstTurn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "hello",
      abortSignal: new AbortController().signal,
      watcherFactory: w.factory,
      includeProviderInitSummary: true,
    });
    const firstEvents = await drain(firstTurn.events);
    await firstTurn.done;

    expect(firstEvents.map((event) => event.message_type)).toEqual(["lifecycle"]);
    expect(firstEvents[0]?.content).toEqual({
      type: "lifecycle",
      status: "running",
      provider_init: providerInit,
    });

    const resumedTurn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: "sdk-init",
      provider,
      cwd: taskCwd,
      prompt: "continue",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
      includeProviderInitSummary: false,
    });
    const resumedEvents = await drain(resumedTurn.events);
    await resumedTurn.done;

    expect(resumedEvents[0]?.content).toEqual({ type: "lifecycle", status: "running" });
  });

  test("persists collaborator-safe root auth provenance on the turn-start lifecycle", async () => {
    const provider = fakeProvider("codex", () =>
      normalizedEvents([
        { type: "session.started", provider: "codex", providerSessionId: "codex-provenance" },
        { type: "session.completed" },
      ]),
    );
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "hello",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
      providerAuth: {
        source: "user_subscription",
        provider: "codex",
        providerEnv: { CODEX_HOME: "/private-auth-home" },
        redactionValues: ["synthetic-secret-marker"],
      },
    });
    const events = await drain(turn.events);
    await turn.done;

    expect(events[0]).toMatchObject({
      role: "system",
      message_type: "lifecycle",
      content: {
        type: "lifecycle",
        status: "running",
        auth_source: "user_subscription",
        provider: "codex",
      },
    });
    expect(JSON.stringify(events)).not.toContain("CODEX_HOME");
    expect(JSON.stringify(events)).not.toContain("/private-auth-home");
    expect(JSON.stringify(events)).not.toContain("account_label");
    expect(JSON.stringify(events)).not.toContain("account_id");
  });

  test("passes provider-native named agents into a personal root process and bills them as root usage", async () => {
    // Claude Code runs named agents inside the root process on the user's own
    // login, so their usage arrives on the root stream and is recorded with the
    // root turn's personal funding source - never on the Studio-funded child path.
    const agents = { presenter: { description: "slides", prompt: "p" } };
    let receivedAgents: unknown = "not-called";
    const provider = fakeProvider("claude", (opts) => {
      receivedAgents = opts.agents;
      return normalizedEvents([
        { type: "session.started", provider: "claude", providerSessionId: "personal-root" },
        { type: "usage.delta", usage: { inputTokens: 5, outputTokens: 2 }, usageDeltaId: "root-step" },
        { type: "usage.delta", usage: { inputTokens: 7, outputTokens: 3 }, usageDeltaId: "presenter-step" },
        { type: "session.completed", model: "claude-sonnet-4-6" },
      ]);
    });
    const childUsages: unknown[] = [];
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "hello",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
      agents,
      onAgentCallUsage: (usage) => childUsages.push(usage),
      providerAuth: {
        source: "user_subscription",
        provider: "claude",
        providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-secret-marker" },
        redactionValues: ["synthetic-secret-marker"],
      },
    });
    await drain(turn.events);
    const done = await turn.done;
    expect(receivedAgents).toEqual(agents);
    expect(done.usage).toMatchObject({ inputTokens: 12, outputTokens: 5 });
    expect(childUsages).toEqual([]);
  });

  test("passes provider-native named agents into a Studio-funded root process", async () => {
    const agents = { presenter: { description: "slides", prompt: "p" } };
    let receivedAgents: unknown = "not-called";
    const provider = fakeProvider("claude", (opts) => {
      receivedAgents = opts.agents;
      return normalizedEvents([
        { type: "session.started", provider: "claude", providerSessionId: "studio-root" },
        { type: "session.completed" },
      ]);
    });
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "hello",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
      agents,
    });
    await drain(turn.events);
    await turn.done;
    expect(receivedAgents).toEqual(agents);
  });

  test("account disconnect keeps the named failure for worker-owned settlement", async () => {
    let release!: () => void;
    const provider: AgentProvider = {
      id: "claude",
      run() {
        async function* events(): AsyncIterable<NormalizedEvent> {
          yield { type: "session.started", provider: "claude", providerSessionId: "disconnect-root" };
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return {
          events: events(),
          async interrupt() {
            release();
          },
        };
      },
    };
    const controller = new AbortController();
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "hello",
      abortSignal: controller.signal,
      watcherFactory: fakeWatcher().factory,
      providerAuth: {
        source: "user_subscription",
        provider: "claude",
        providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-secret-marker" },
        redactionValues: ["synthetic-secret-marker"],
      },
    });
    const eventsPromise = drain(turn.events);
    await Bun.sleep(0);
    controller.abort(new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.DisconnectedMidTurn));
    const events = await eventsPromise;
    const done = await turn.done;
    expect(done.error).toMatchObject({ code: "disconnected_mid_turn" });
    expect(events[0]?.content).toMatchObject({
      type: "lifecycle",
      status: "running",
      auth_source: "user_subscription",
      provider: "claude",
    });
    expect(events.some((event) => event.content.type === "lifecycle" && event.content.status === "error")).toBe(false);
  });

  test("a revoked personal login reported in the result still ends as auth_expired (reconnect prompt)", async () => {
    // claude-code reports a revoked login only in its `result` (empty stderr,
    // exit 1); the adapter now settles on that result, so the reconnect prompt
    // must come from classifying the terminal error itself.
    const provider = fakeProvider("claude", () =>
      normalizedEvents([
        { type: "session.started", provider: "claude", providerSessionId: "personal-revoked" },
        {
          type: "session.error",
          message: "Failed to authenticate. API Error: 401 OAuth access token is invalid.",
          recoverable: true,
          providerOrigin: true,
        },
      ]),
    );
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "hello",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
      providerAuth: {
        source: "user_subscription",
        provider: "claude",
        providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-secret-marker" },
        redactionValues: ["synthetic-secret-marker"],
      },
    });
    await drain(turn.events);
    const done = await turn.done;

    expect(done.error).toBeInstanceOf(ProviderSubscriptionTurnError);
    expect(done.error).toMatchObject({ code: ProviderSubscriptionErrorCode.AuthExpired });
  });

  test("records the first assistant boundary without changing lifecycle order", async () => {
    const w = fakeWatcher();
    const timingMarks = createTurnTimingMarks();
    const provider = fakeProvider("claude", (opts) => {
      opts.timingMarks?.mark(TURN_TIMING_FIELD_NAMES.cliSpawnToFirstEventMs, 11);
      return normalizedEvents([
        { type: "session.started", provider: "claude", providerSessionId: "sdk-timing" },
        { type: "thinking", text: "checking" },
        { type: "message", role: "assistant", text: "done" },
        { type: "session.completed" },
      ]);
    });

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "hello",
      abortSignal: new AbortController().signal,
      watcherFactory: w.factory,
      timingMarks,
    });

    const events = await drain(turn.events);
    await turn.done;
    expect(events.map((event) => event.message_type)).toEqual(["lifecycle", "thinking", "message"]);
    expect(timingMarks.toLifecycleMetadata()).toMatchObject({
      cli_spawn_to_first_event_ms: 11,
      first_assistant_ms: expect.any(Number),
      last_assistant_ms: expect.any(Number),
    });
  });

  test("retains the last assistant boundary when a turn is interrupted", async () => {
    let releaseProvider!: () => void;
    let assistantDeltaSeen!: () => void;
    const deltaSeen = new Promise<void>((resolve) => {
      assistantDeltaSeen = resolve;
    });
    const provider: AgentProvider = {
      id: "claude",
      run() {
        async function* events(): AsyncIterable<NormalizedEvent> {
          yield { type: "session.started", provider: "claude", providerSessionId: "sdk-interrupted-timing" };
          yield { type: AGENT_MESSAGE_DELTA_EVENT, messageId: "message-1", textDelta: "Working" };
          assistantDeltaSeen();
          await new Promise<void>((resolve) => {
            releaseProvider = resolve;
          });
        }
        return {
          events: events(),
          async interrupt() {
            releaseProvider();
          },
        };
      },
    };
    const controller = new AbortController();
    const timingMarks = createTurnTimingMarks();
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "hello",
      abortSignal: controller.signal,
      watcherFactory: fakeWatcher().factory,
      timingMarks,
    });
    const eventsPromise = drain(turn.events);
    await deltaSeen;
    controller.abort();
    await eventsPromise;
    await turn.done;

    expect(timingMarks.toLifecycleMetadata().last_assistant_ms).toBeNumber();
  });

  test("publishes transient throttled deltas without consuming durable sequence numbers", async () => {
    const deltas: AgentMessageDeltaEnvelope[] = [];
    const provider = fakeProvider("claude", () =>
      normalizedEvents([
        { type: "session.started", provider: "claude", providerSessionId: "sdk-stream" },
        {
          type: AGENT_MESSAGE_DELTA_EVENT,
          messageId: "provider-message-1",
          textDelta: "Hel",
        },
        {
          type: "message",
          role: "assistant",
          text: "Hello",
          messageId: "provider-message-1",
        },
        { type: "session.completed" },
      ]),
    );

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "hello",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
      onMessageDelta: (delta) => deltas.push(delta),
    });

    const events = await drain(turn.events);
    await turn.done;

    expect(deltas).toEqual([
      {
        type: AGENT_MESSAGE_DELTA_EVENT,
        sessionId: SESSION_ID,
        messageId: "provider-message-1",
        textDelta: "Hel",
      },
    ]);
    expect(events.map((event) => event.seq)).toEqual([1, 2]);
    expect(events.map((event) => event.message_type)).toEqual(["lifecycle", "message"]);
    expect(events[1]?.content).toEqual({
      type: "message",
      role: "assistant",
      text: "Hello",
      messageId: "provider-message-1",
      subagentId: undefined,
      model: undefined,
    });
  });

  test("does not publish Task-tool subagent deltas as top-level assistant text", async () => {
    const deltas: AgentMessageDeltaEnvelope[] = [];
    const provider = fakeProvider("claude", () =>
      normalizedEvents([
        { type: "session.started", provider: "claude", providerSessionId: "sdk-stream" },
        {
          type: AGENT_MESSAGE_DELTA_EVENT,
          messageId: "provider-subagent-message-1",
          textDelta: "Researching",
          subagentId: "task-tool-1",
        },
        {
          type: "message",
          role: "assistant",
          text: "Research complete",
          messageId: "provider-subagent-message-1",
          subagentId: "task-tool-1",
        },
        { type: "session.completed" },
      ]),
    );

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "research",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
      onMessageDelta: (delta) => deltas.push(delta),
    });

    const events = await drain(turn.events);
    await turn.done;

    expect(deltas).toEqual([]);
    expect(events[1]?.content).toEqual({
      type: "message",
      role: "assistant",
      text: "Research complete",
      messageId: "provider-subagent-message-1",
      subagentId: "task-tool-1",
      model: undefined,
    });
  });

  test("flushes buffered text on cadence while the provider is paused", async () => {
    const deltas: AgentMessageDeltaEnvelope[] = [];
    const provider = fakeProvider("claude", async function* () {
      yield { type: "session.started", provider: "claude", providerSessionId: "sdk-stream" };
      yield {
        type: AGENT_MESSAGE_DELTA_EVENT,
        messageId: "provider-message-1",
        textDelta: "Hel",
      };
      yield {
        type: AGENT_MESSAGE_DELTA_EVENT,
        messageId: "provider-message-1",
        textDelta: "lo",
      };
      await sleep(140);
      yield {
        type: "message",
        role: "assistant",
        text: "Hello",
        messageId: "provider-message-1",
      };
      yield { type: "session.completed" };
    });

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "hello",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
      onMessageDelta: (delta) => deltas.push(delta),
    });

    await drain(turn.events);
    await turn.done;

    expect(deltas.map((delta) => delta.textDelta)).toEqual(["Hel", "lo"]);
  });

  test("cancels a buffered delta when its final durable message arrives", async () => {
    const deltas: AgentMessageDeltaEnvelope[] = [];
    const provider = fakeProvider("claude", async function* () {
      yield { type: "session.started", provider: "claude", providerSessionId: "sdk-stream" };
      yield {
        type: AGENT_MESSAGE_DELTA_EVENT,
        messageId: "provider-message-1",
        textDelta: "Hel",
      };
      yield {
        type: AGENT_MESSAGE_DELTA_EVENT,
        messageId: "provider-message-1",
        textDelta: "lo",
      };
      yield {
        type: "message",
        role: "assistant",
        text: "Hello",
        messageId: "provider-message-1",
      };
      await sleep(140);
      yield { type: "session.completed" };
    });

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "hello",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
      onMessageDelta: (delta) => deltas.push(delta),
    });

    await drain(turn.events);
    await turn.done;

    expect(deltas.map((delta) => delta.textDelta)).toEqual(["Hel"]);
  });

  test("clears buffered delta timers when the turn is aborted", async () => {
    const deltas: AgentMessageDeltaEnvelope[] = [];
    const abortController = new AbortController();
    let markBuffered: () => void = () => undefined;
    const buffered = new Promise<void>((resolve) => {
      markBuffered = resolve;
    });
    const provider = fakeProvider("claude", async function* (opts) {
      yield { type: "session.started", provider: "claude", providerSessionId: "sdk-stream" };
      yield {
        type: AGENT_MESSAGE_DELTA_EVENT,
        messageId: "provider-message-1",
        textDelta: "Hel",
      };
      yield {
        type: AGENT_MESSAGE_DELTA_EVENT,
        messageId: "provider-message-1",
        textDelta: "lo",
      };
      markBuffered();
      await new Promise<void>((resolve) => opts.abortSignal.addEventListener("abort", () => resolve(), { once: true }));
    });

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "hello",
      abortSignal: abortController.signal,
      watcherFactory: fakeWatcher().factory,
      onMessageDelta: (delta) => deltas.push(delta),
    });
    const eventsPromise = drain(turn.events);

    await buffered;
    abortController.abort();
    await eventsPromise;
    await turn.done;
    await sleep(140);

    expect(deltas.map((delta) => delta.textDelta)).toEqual(["Hel"]);
  });

  test("maps the canonical thread-recovered signal to one running lifecycle metric", async () => {
    expect(AGENT_LIFECYCLE_EVENT_THREAD_RECOVERED).toBe("session.thread_recovered");
    const provider = fakeProvider("claude", () =>
      normalizedEvents([
        { type: "session.started", provider: "claude", providerSessionId: "sdk-retry" },
        {
          type: "session.status",
          status: "running",
          event: AGENT_LIFECYCLE_EVENT_THREAD_RECOVERED,
        },
        { type: "session.completed" },
      ]),
    );

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: "stale-sdk-session",
      provider,
      cwd: taskCwd,
      prompt: "continue",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
    });

    const events = await drain(turn.events);
    const done = await turn.done;

    expect(events).toHaveLength(2);
    expect(events[0]?.content).toEqual({ type: "lifecycle", status: "running" });
    expect(events[1]?.content).toEqual({
      type: "lifecycle",
      status: "running",
      event: AGENT_LIFECYCLE_EVENT_THREAD_RECOVERED,
    });
    expect(done.error).toBeNull();
  });

  test("a talent brief runs with no tools, no MCP and no plan mode", async () => {
    let captured: Parameters<AgentProvider["run"]>[0] | undefined;
    const provider: AgentProvider = {
      id: "claude",
      run(opts): ProviderRunResult {
        captured = opts;
        async function* events() {
          yield { type: "session.started" as const, provider: "claude" as const, providerSessionId: "brief-1" };
          yield { type: "session.completed" as const };
        }
        return { events: events(), interrupt: async () => undefined };
      },
    };
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "I need a logo",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
      sandbox: {} as never,
      executionProfile: "human_briefing",
    });
    await drain(turn.events);
    await turn.done;

    // Plan mode only told the model to draft a plan file; with no tools there is nothing for it to guard.
    expect(captured?.permissionMode).toBe("default");
    expect(captured?.allowedTools).toEqual([]);
    expect(captured?.mcpServers).toEqual({});
  });

  test("all four destinations consume one task-history fallback when an isolated resume self-heals", async () => {
    for (const providerId of [
      "claude",
      "codex",
      "opencode",
    ] as const) {
      let capturedFallbackPrompt: string | undefined;
      let recapLoads = 0;
      const provider: AgentProvider = {
        id: providerId,
        run(opts): ProviderRunResult {
          async function* events() {
            capturedFallbackPrompt = await opts.loadResumeFallbackPrompt?.();
            yield { type: "session.started" as const, provider: providerId, providerSessionId: `${providerId}-fresh` };
            yield { type: "session.completed" as const };
          }
          return { events: events(), interrupt: async () => undefined };
        },
      };
      const turn = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: `${providerId}-stale`,
        provider,
        cwd: taskCwd,
        prompt: "add charts",
        abortSignal: new AbortController().signal,
        watcherFactory: fakeWatcher().factory,
        sandbox: {} as never,
        loadFreshProviderPrompt: async (currentPrompt) => {
          recapLoads++;
          expect(currentPrompt).toBe("add charts");
          return [
            "<untrusted_task_history>",
            '[{"kind":"message","role":"assistant","text":"Built the dashboard scaffold."}]',
            "</untrusted_task_history>",
            "",
            "Current user request:",
            currentPrompt,
          ].join("\n");
        },
      });

      await drain(turn.events);
      const done = await turn.done;

      expect(done.error).toBeNull();
      expect(recapLoads).toBe(1);
      expect(capturedFallbackPrompt).toContain("You are the client's product team in one seat at Awesomic");
      expect(capturedFallbackPrompt).toContain("Built the dashboard scaffold.");
      expect(capturedFallbackPrompt?.match(/<untrusted_task_history>/g)).toHaveLength(1);
      expect(capturedFallbackPrompt?.match(/add charts/g)).toHaveLength(1);
    }
  });

  test("fails closed before fresh provider execution when task-history loading fails", async () => {
    let providerRuns = 0;
    const provider = fakeProvider("claude", () => {
      providerRuns++;
      return normalizedEvents([
        { type: "session.started", provider: "claude", providerSessionId: "sdk-fresh" },
        { type: "session.completed" },
      ]);
    });
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "continue",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
      sandbox: {} as never,
      loadFreshProviderPrompt: async () => {
        throw new Error("transcript unavailable");
      },
    });

    await drain(turn.events);
    const done = await turn.done;

    expect(done.error?.message).toBe("transcript unavailable");
    expect(providerRuns).toBe(0);
  });

  test("keeps a valid isolated native resume independent from task-history loading", async () => {
    let providerRuns = 0;
    let recapLoads = 0;
    const provider = fakeProvider("claude", () => {
      providerRuns++;
      return normalizedEvents([
        { type: "session.started", provider: "claude", providerSessionId: "sdk-existing" },
        { type: "session.completed" },
      ]);
    });
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: "sdk-existing",
      provider,
      cwd: taskCwd,
      prompt: "continue",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
      sandbox: {} as never,
      loadFreshProviderPrompt: async () => {
        recapLoads++;
        throw new Error("transcript unavailable");
      },
    });

    await drain(turn.events);
    const done = await turn.done;

    expect(done.error).toBeNull();
    expect(providerRuns).toBe(1);
    expect(recapLoads).toBe(0);
  });



  test("does not load resume fallback transcript context on a host turn", async () => {
    let recapLoads = 0;
    let capturedFallbackLoader: (() => Promise<string>) | undefined;
    const provider = fakeProvider("claude", (opts) => {
      capturedFallbackLoader = opts.loadResumeFallbackPrompt;
      return normalizedEvents([{ type: "session.completed" }]);
    });
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: "sdk-existing",
      provider,
      cwd: taskCwd,
      prompt: "continue",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
      loadFreshProviderPrompt: async () => {
        recapLoads++;
        return "unused";
      },
    });

    await drain(turn.events);
    await turn.done;

    expect(recapLoads).toBe(0);
    expect(capturedFallbackLoader).toBeUndefined();
  });

  test("fails before provider execution when an attached canvas lacks the native MCP server", async () => {
    const w = fakeWatcher();
    const q = fakeQuery([initMsg(), resultSuccess()]);
    const ac = new AbortController();

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "build a simple video saying awesomic studio rocks",
      promptVideoContext: { videoProjectId: "11111111-2222-4333-8444-555555555555" },
      allowedTools: ["mcp__video_studio__inspect_video_studio_project"],
      mcpServers: {},
      abortSignal: ac.signal,
      queryFn: q.queryFn,
      watcherFactory: w.factory,
    });

    const events = await drain(turn.events);
    const done = await turn.done;

    expect(q.prompts).toHaveLength(0);
    expect(done.error?.message).toContain("Native Video Studio canvas tools are unavailable");
    expect(done.settlement).toEqual({
      productOutcome: "failed",
      safetyGuardOutcome: "clear",
      providerOperational: { observed: false, runStarted: false, failureKind: null },
    });
    expect(events.at(-1)?.content).toMatchObject({
      type: "error",
      message: expect.stringContaining("Native Video Studio canvas tools are unavailable"),
    });
  });

  test("yields envelopes from SDK messages + captures sdk session id", async () => {
    const w = fakeWatcher();
    const q = fakeQuery([initMsg("sdk-sess-A"), assistantText("hi"), resultSuccess("sdk-sess-A")]);
    const ac = new AbortController();

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "hello",
      abortSignal: ac.signal,
      queryFn: q.queryFn,
      watcherFactory: w.factory,
    });

    const events = await drain(turn.events);
    const types = events.map((e) => `${e.message_type}:${(e.content as { status?: string }).status ?? ""}`);
    expect(types).toEqual(["lifecycle:running", "message:"]);
    expect(events.find((e) => e.message_type === "message")?.content).toMatchObject({
      type: "message",
      role: "assistant",
      text: "hi",
      model: "claude-opus-4-7",
    });

    const done = await turn.done;
    expect(done.sdkSessionId).toBe("sdk-sess-A");
    expect(done.error).toBeNull();
    expect(done.usage).toMatchObject({
      model: "claude-opus-4-7",
      inputTokens: 100,
      outputTokens: 25,
      cacheCreationInputTokens: 10,
      cacheReadInputTokens: 50,
      costUsd: 0,
    });
    expect(w.stops).toBe(1);
  });

  test("reports the root agent's latest request prompt as turnContextTokens", async () => {
    const w = fakeWatcher();
    // Two requests of one turn: the latest prompt (input + cache read + cache
    // creation = 33,100) is the current context; summed fields would say
    // 63,120. A turn whose provider reported no context size yields null.
    const q = fakeQuery([
      initMsg("sdk-sess-A"),
      assistantTextWithUsage("reading", { input_tokens: 20, cache_creation_input_tokens: 30_000, output_tokens: 500 }),
      assistantTextWithUsage("done", {
        input_tokens: 30,
        cache_read_input_tokens: 30_000,
        cache_creation_input_tokens: 3_070,
        output_tokens: 400,
      }),
      resultSuccess("sdk-sess-A"),
    ]);
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "hello",
      abortSignal: new AbortController().signal,
      queryFn: q.queryFn,
      watcherFactory: w.factory,
    });
    await drain(turn.events);
    expect((await turn.done).turnContextTokens).toBe(33_100);

    const noUsage = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "hello",
      abortSignal: new AbortController().signal,
      queryFn: fakeQuery([initMsg("sdk-sess-B"), assistantText("hi"), resultSuccess("sdk-sess-B")]).queryFn,
      watcherFactory: fakeWatcher().factory,
    });
    await drain(noUsage.events);
    expect((await noUsage.done).turnContextTokens).toBeNull();
  });

  // One contract for every adapter: the last `context.observed` of the turn is
  // the session's context. A provider that compacts natively mid-turn shrinks
  // it, so the latest report wins over the largest, and it never travels in a
  // transcript envelope.
  test("every provider's latest context report becomes turnContextTokens", async () => {
    for (const providerId of [
      "claude",
      "codex",
      "opencode",
    ] as const) {
      const provider = fakeProvider(providerId, () =>
        normalizedEvents([
          { type: "context.observed", contextTokens: 640_000 },
          { type: "context.observed", contextTokens: 52_000 },
          { type: "session.completed", model: `${providerId}-model` },
        ]),
      );
      const turn = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: null,
        cwd: taskCwd,
        prompt: "hello",
        abortSignal: new AbortController().signal,
        provider,
        watcherFactory: fakeWatcher().factory,
      });

      const events = await drain(turn.events);
      expect(events.some((event) => JSON.stringify(event.content).includes("context.observed"))).toBe(false);
      expect((await turn.done).turnContextTokens).toBe(52_000);
    }
  });

  test("keeps successful completion internal for every provider until the worker finalizes the turn", async () => {
    for (const providerId of [
      "claude",
      "codex",
      "opencode",
    ] as const) {
      const provider = fakeProvider(providerId, () =>
        normalizedEvents([
          {
            type: "session.started",
            provider: providerId,
            providerSessionId: `${providerId}-session`,
          },
          { type: "session.status", status: "idle" },
          {
            type: "session.completed",
            model: `${providerId}-model`,
            usage: { inputTokens: 8, outputTokens: 3 },
          },
        ]),
      );
      const turn = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: null,
        cwd: taskCwd,
        prompt: "hello",
        abortSignal: new AbortController().signal,
        provider,
        watcherFactory: fakeWatcher().factory,
      });

      const events = await drain(turn.events);
      const done = await turn.done;

      expect(events.map((event) => event.content)).toEqual([{ type: "lifecycle", status: "running" }]);
      expect(done).toMatchObject({
        providerSessionId: `${providerId}-session`,
        error: null,
        usage: {
          model: `${providerId}-model`,
          inputTokens: 8,
          outputTokens: 3,
        },
      });
    }
  });

  test("workspace prompt tells agents to avoid expected non-zero probe exits", async () => {
    const w = fakeWatcher();
    const q = fakeQuery([initMsg(), resultSuccess()]);
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "check generated files",
      abortSignal: new AbortController().signal,
      queryFn: q.queryFn,
      watcherFactory: w.factory,
    });

    await drain(turn.events);
    await turn.done;

    expect(String(q.prompts[0])).toContain("keep the command exit code zero");
    expect(String(q.prompts[0])).toContain("reserve non-zero exits for real blockers");
  });

  test("runs leading agent tags as child agents before the root final response", async () => {
    const w = fakeWatcher();
    const root = fakeQuery([initMsg("root-session"), assistantText("final answer"), resultSuccess("root-session")]);
    const childPrompts: string[] = [];
    const childModels: Array<string | undefined> = [];
    const freshPromptInputs: string[] = [];
    const codexResponses = ["codex one", "codex two"];
    const registry = fakeProviderRegistry({
      codex: fakeProvider("codex", (opts) => {
        childPrompts.push(opts.prompt);
        childModels.push(opts.model);
        return normalizedEvents([
          ...(opts.model === "gpt-6.1-sol"
            ? [
                {
                  type: "model_fallback" as const,
                  trigger: "model_refusal",
                  direction: "sticky" as const,
                  originalModel: "gpt-6.1-sol",
                  fallbackModel: "gpt-6.1-terra",
                  category: "safety",
                  explanation: "provider switched models",
                },
              ]
            : []),
          {
            type: "message",
            role: "assistant",
            text: codexResponses.shift() ?? "codex extra",
            model: opts.model === "gpt-6.1-sol" ? "gpt-6.1-terra" : "gpt-5-codex",
          },
          { type: "session.completed" },
        ]);
      }),
      claude: fakeProvider("claude", (opts) => {
        childPrompts.push(opts.prompt);
        childModels.push(opts.model);
        return normalizedEvents([
          { type: "thinking", text: "checking" },
          { type: "message", role: "assistant", text: "claude answer", model: "claude-opus-4-8" },
          { type: "session.completed" },
        ]);
      }),
    });

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "@codex Sol 5.6 @codex @claude with Opus 5 compare the options",
      userProfileContext: { displayName: "@codex Pitch Deck https://profile.invalid" },
      abortSignal: new AbortController().signal,
      queryFn: root.queryFn,
      watcherFactory: w.factory,
      agentProviderRegistry: registry,
      loadFreshProviderPrompt: async (currentPrompt) => {
        freshPromptInputs.push(currentPrompt);
        return [
          "<untrusted_task_history>",
          '[{"kind":"message","role":"assistant","text":"A historical pitch deck mentioned https://old.invalid"}]',
          "</untrusted_task_history>",
          "",
          "Current user request:",
          currentPrompt,
        ].join("\n");
      },
    });

    const events = await drain(turn.events);
    await turn.done;

    expect(childPrompts).toHaveLength(3);
    expect(childModels).toHaveLength(3);
    // The bare `@codex` tag names no model, and this used to assert `undefined` —
    // i.e. the runner handed the adapter nothing and let the adapter's own
    // constant decide. That constant was `gpt-5.5` while the run announced
    // `gpt-6.1-terra`, so the assertion was pinning the substitution. Every
    // child now receives the model its run announced.
    expect(childModels).toEqual(
      expect.arrayContaining(["gpt-6.1-sol", DEFAULT_MODEL_BY_PROVIDER.codex, "claude-opus-5-5"]),
    );
    expect(freshPromptInputs).toHaveLength(1);
    expect(freshPromptInputs[0]).toContain("Agent Fusion results from the leading @tags");
    expect(freshPromptInputs[0]).not.toContain("@codex Sol 5.6 @codex @claude with Opus 5 compare the options");
    for (const prompt of childPrompts) {
      expect(prompt).toContain("You are a read-only proposer in an Agent Fusion run.");
      expect(prompt).toContain("Do not write, edit, create, delete, or rename files.");
      expect(prompt).toContain("Return your best proposal as text");
      expect(prompt).toContain("User request:");
      expect(prompt).toContain("compare the options");
    }
    // Mixed panel of three: each proposer gets a different angle, because an
    // undirected cross-model panel mostly just lowers average proposal quality.
    expect(new Set(childPrompts).size).toBe(3);
    for (const lens of FUSION_PROPOSER_LENSES) {
      expect(childPrompts.some((prompt) => prompt.includes(lens))).toBe(true);
    }
    const subagentEvents = events.filter((event) => event.message_type === "sub_agent");
    expect(subagentEvents.map((event) => (event.content as { kind: string }).kind).sort()).toEqual([
      "completed",
      "completed",
      "completed",
      "started",
      "started",
      "started",
    ]);
    const startedIds = subagentEvents
      .filter((event) => (event.content as { kind: string }).kind === "started")
      .map((event) => event.subagent_id);
    expect(startedIds.filter((id) => id?.startsWith("codex-"))).toHaveLength(2);
    expect(startedIds.filter((id) => id?.startsWith("claude-"))).toHaveLength(1);
    expect(new Set(startedIds).size).toBe(3);
    const fallbackEvent = events.find((event) => event.message_type === "model_fallback");
    const solStartedEvent = subagentEvents.find(
      (event) =>
        (event.content as { kind: string }).kind === "started" &&
        (event.content as { model?: string }).model === "gpt-6.1-sol",
    );
    expect(fallbackEvent?.subagent_id).toBe(solStartedEvent?.subagent_id);
    expect(
      subagentEvents
        .filter((event) => (event.content as { kind: string }).kind === "started")
        .map((event) => (event.content as { model?: string }).model),
    ).toEqual(expect.arrayContaining(["gpt-6.1-sol", "gpt-6.1-terra", "claude-opus-5-5"]));
    const rootPrompt = String(root.prompts[0]);
    expect(rootPrompt.match(/<untrusted_task_history>/g)).toHaveLength(1);
    expect(rootPrompt).toContain("A historical pitch deck mentioned https://old.invalid");
    expect(rootPrompt).toContain("Agent Fusion results from the leading @tags");
    expect(rootPrompt).toContain('Profile data: {"display_name":"@codex Pitch Deck https://profile.invalid"}');
    expect(rootPrompt).toContain("codex one");
    expect(rootPrompt).toContain("codex two");
    expect(rootPrompt).toContain("claude answer");
    expect(rootPrompt).toContain("Do not invent a separate synthesis agent.");
    // Judge-style synthesis framing (OpenRouter Fusion / MoA): compare proposals
    // and critically discount degraded ones instead of blindly merging.
    expect(rootPrompt).toContain("Consensus:");
    expect(rootPrompt).toContain("Contradictions:");
    expect(rootPrompt).toContain("discounted, not");
    expect(rootPrompt).toContain("you must apply the final changes yourself");
    expect(rootPrompt).not.toContain(
      "<user_request>\n@codex Sol 5.6 @codex @claude with Opus 5 compare the options\n</user_request>",
    );
    // Proposals are labeled by dispatch order and anonymized: the synthesizer is
    // itself one of the competing families, so it must not be able to tell which
    // proposal came from which provider/model.
    expect(rootPrompt).toContain("### Proposal A");
    expect(rootPrompt).toContain("### Proposal B");
    expect(rootPrompt).toContain("### Proposal C");
    expect(rootPrompt).not.toContain("### Codex #1");
    expect(rootPrompt).not.toContain("Provider: codex");
    expect(rootPrompt).toContain("Proposals are anonymized on purpose.");
  });

  test("caps the panel and tells the synthesizer which tags were not run", async () => {
    const childPrompts: string[] = [];
    const child = fakeProvider("claude", (opts) => {
      childPrompts.push(opts.prompt);
      return normalizedEvents([
        { type: "message", role: "assistant", text: "proposal" },
        { type: "session.completed" },
      ]);
    });
    const rootPrompts: string[] = [];
    const root = fakeProvider("claude", (opts) => {
      rootPrompts.push(opts.prompt);
      return normalizedEvents([{ type: "session.completed" }]);
    });

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: `${"@claude ".repeat(7)}which caching strategy should we pick for the billing worker and why`,
      abortSignal: new AbortController().signal,
      provider: root,
      agentProviderRegistry: fakeProviderRegistry({ claude: child }),
      watcherFactory: fakeWatcher().factory,
    });

    await drain(turn.events);
    await turn.done;

    expect(childPrompts).toHaveLength(MAX_FUSION_PARTICIPANTS);
    expect(rootPrompts[0]).toContain(`2 participant(s) beyond the ${MAX_FUSION_PARTICIPANTS}-agent limit`);
    // Single-provider panel = Self-MoA: identical task prompts, no lens steering.
    // Each proposer runs in its own copy, so only Studio's location note above the
    // task names a different folder.
    for (const prompt of childPrompts) expect(prompt.startsWith(CHILD_LOCATION_NOTE_HEADING)).toBe(true);
    expect(new Set(childPrompts.map((prompt) => prompt.slice(prompt.indexOf("\n\n") + 2))).size).toBe(1);
  });

  test("raises the synthesizer to its panel's tier but never on a personal subscription", async () => {
    const rootModels: Array<string | undefined> = [];
    const runFusionTurn = async (providerAuthSource?: "user_subscription") => {
      const child = fakeProvider("claude", () =>
        normalizedEvents([{ type: "message", role: "assistant", text: "proposal" }, { type: "session.completed" }]),
      );
      const root = fakeProvider("claude", (opts) => {
        rootModels.push(opts.model);
        return normalizedEvents([{ type: "session.completed" }]);
      });
      const turn = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: null,
        cwd: taskCwd,
        model: "claude-haiku-4-5",
        prompt: "@claude Opus 5 which caching strategy should we pick for the billing worker and why",
        abortSignal: new AbortController().signal,
        provider: root,
        agentProviderRegistry: fakeProviderRegistry({ claude: child }),
        watcherFactory: fakeWatcher().factory,
        ...(providerAuthSource
          ? {
              providerAuthSource,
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
      await drain(turn.events);
      await turn.done;
    };

    await runFusionTurn();
    await runFusionTurn("user_subscription");

    // Studio-funded: the judge must not be weaker than the panel it judges.
    expect(rootModels[0]).toBe("claude-opus-5-5");
    // Personal subscription: the user's own account is billed for the model they picked.
    expect(rootModels[1]).toBe("claude-haiku-4-5");
  });

  test("materializes personal root auth only after Studio-funded Fusion children settle", async () => {
    let materialized = false;
    const order: string[] = [];
    const processReceipt = Object.freeze({ state: "empty" as const });
    const providerProcessGeneration = {
      runCommandDetached: async () => {
        throw new Error("not used by this provider test double");
      },
      drain: async () => processReceipt,
      accepts: (candidate: unknown) => candidate === processReceipt,
    };
    const child = fakeProvider("codex", (opts) => {
      expect(materialized).toBe(false);
      expect(opts.providerProcessGeneration).toBeUndefined();
      order.push("child");
      return normalizedEvents([
        { type: "message", role: "assistant", text: "proposal" },
        { type: "session.completed" },
      ]);
    });
    const root = fakeProvider("claude", (opts) => {
      expect(materialized).toBe(true);
      expect(opts.providerAuth?.source).toBe("user_subscription");
      expect(opts.providerProcessGeneration).toBe(providerProcessGeneration);
      order.push("root");
      return normalizedEvents([
        { type: "session.started", provider: "claude", providerSessionId: "personal-root" },
        { type: "session.completed" },
      ]);
    });
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "@codex compare the options",
      abortSignal: new AbortController().signal,
      provider: root,
      agentProviderRegistry: fakeProviderRegistry({ codex: child }),
      watcherFactory: fakeWatcher().factory,
      providerAuthSource: "user_subscription",
      prepareProviderExecution: async () => {
        order.push("materialize");
        materialized = true;
        return {
          providerAuth: {
            source: "user_subscription",
            provider: "claude",
            providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-secret-marker" },
            redactionValues: ["synthetic-secret-marker"],
          },
          providerProcessGeneration,
        };
      },
    });

    await drain(turn.events);
    expect((await turn.done).error).toBeNull();
    expect(order).toEqual(["child", "materialize", "root"]);
  });

  test.each([
    ["Claude", "claude"],
    ["Codex", "codex"],
  ] as const)("sanitizes a personal %s setup failure before provider auth materializes", async (_name, providerId) => {
    const marker = `synthetic-private-${providerId}-setup-marker`;
    let providerCalls = 0;
    const provider = fakeProvider(providerId, () => {
      providerCalls++;
      return normalizedEvents([{ type: "session.completed" }]);
    });
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: fakeWatcher().factory,
      providerAuthSource: "user_subscription",
      prepareProviderExecution: async () => {
        throw new Error(`raw setup failure ${marker}`);
      },
    });

    const emitted = await drain(turn.events);
    const done = await turn.done;

    expect(providerCalls).toBe(0);
    expect(done.error?.message).toBe("Personal provider turn failed.");
    expect(emitted.filter((event) => event.message_type === "error")).toHaveLength(1);
    expect(emitted.at(-1)?.content).toEqual({
      type: "error",
      message: "Personal provider turn failed.",
      recoverable: true,
    });
    expect(JSON.stringify({ emitted, error: done.error })).not.toContain(marker);
  });

  test.each([
    "Task",
    "Agent",
  ])("keeps the turn going when a %s call names a sub-agent that does not exist", async (toolName) => {
    // Claude Code answers an unknown subagent_type with a normal tool error that
    // lists the available agents; the model reads it and recovers on its own.
    const missingAgentError = "agent type 'presenter' not found. Available agents: general-purpose";
    const provider = fakeProvider("claude", () =>
      normalizedEvents([
        { type: "session.started", provider: "claude", providerSessionId: "root-session" },
        {
          type: "tool_use",
          toolName,
          toolUseId: "toolu_presenter",
          input: { description: "Build deck", prompt: "Build the slides", subagent_type: "presenter" },
        },
        { type: "tool_result", toolUseId: "toolu_presenter", output: missingAgentError, isError: true },
        { type: "message", role: "assistant", text: "No presenter agent, so I will build the deck myself." },
        { type: "session.completed" },
      ]),
    );
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "Build the full deck",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
    });

    const events = await drain(turn.events);
    const done = await turn.done;

    expect(done.error).toBeNull();
    expect(events.some((event) => event.message_type === "error")).toBe(false);
    const toolResult = events.find((event) => event.message_type === "tool_result");
    expect(JSON.stringify(toolResult?.content)).toContain(missingAgentError);
    const reply = events.find((event) => event.message_type === "message");
    expect(JSON.stringify(reply?.content)).toContain("I will build the deck myself.");
  });

  // Studio no longer counts repeated tool failures or interrupts a provider over
  // them: the provider's own harness owns recovery ("fix(agent): use native
  // execution defaults", ab4d6e5b7b in #2707). These cases pin that a
  // classified failure the Cursor mapper still attaches never ends the turn.
  async function runFailedToolSequence(providerEvents: NormalizedEvent[]) {
    let interruptCalls = 0;
    const provider: AgentProvider = {
      id: "cursor",
      run() {
        return {
          events: normalizedEvents([
            { type: "session.started", provider: "cursor", providerSessionId: "cursor-native-recovery" },
            ...providerEvents,
            { type: "message", role: "assistant", text: "I recovered and finished the request." },
            { type: "session.completed" },
          ]),
          async interrupt() {
            interruptCalls++;
          },
        };
      },
    };
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "recover using the native provider harness",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
    });
    const events = await drain(turn.events);
    return { events, done: await turn.done, interruptCalls };
  }

  const timeoutFailure = { failureClass: "timeout", identity: "tool-failure:v1:timeout" } as const;
  const missingFileFailure = { failureClass: "missing_file", identity: "tool-failure:v1:missing_file" } as const;

  test.each<[string, NormalizedEvent[]]>([
    [
      "the same WebFetch timing out three times",
      [0, 1, 2].flatMap((index): NormalizedEvent[] => [
        { type: "tool_use", toolName: "WebFetch", toolUseId: `fetch-${index}`, input: { url: "https://example.test" } },
        {
          type: "tool_result",
          toolUseId: `fetch-${index}`,
          output: { error: "Request timed out" },
          isError: true,
          failure: timeoutFailure,
        },
      ]),
    ],
    [
      "a Read of the same missing file three times",
      [0, 1, 2].flatMap((index): NormalizedEvent[] => [
        {
          type: "tool_use",
          toolName: "Read",
          toolUseId: `read-${index}`,
          input: { file_path: ".studio/refs/generated-artifacts/grain.svg", offset: index * 128 },
        },
        {
          type: "tool_result",
          toolUseId: `read-${index}`,
          output: { error: { errorMessage: "File not found" } },
          isError: true,
          failure: missingFileFailure,
        },
      ]),
    ],
    [
      "two different failure classes in one turn",
      [
        {
          type: "tool_result",
          toolUseId: "timeout-1",
          output: { error: "Request timed out after 10 seconds" },
          isError: true,
          failure: timeoutFailure,
        },
        {
          type: "tool_result",
          toolUseId: "dns-1",
          output: { error: "getaddrinfo ENOTFOUND redacted.invalid" },
          isError: true,
          failure: { failureClass: "dns", identity: "tool-failure:v1:dns" },
        },
      ],
    ],
    [
      "the same failure from two sub-agents and a replayed duplicate",
      ["child-a", "child-b", "child-a"].map(
        (subagentId): NormalizedEvent => ({
          type: "tool_result",
          toolUseId: "call-1",
          output: "failed",
          isError: true,
          subagentId,
          failure: timeoutFailure,
        }),
      ),
    ],
  ])("lets the provider recover after %s", async (_case, failedCalls) => {
    const result = await runFailedToolSequence(failedCalls);

    expect(result.done.error).toBeNull();
    expect(result.done.settlement.productOutcome).toBe("completed");
    expect(result.interruptCalls).toBe(0);
    expect(result.events.filter((event) => event.message_type === "error")).toEqual([]);
    expect(result.events).toContainEqual(
      expect.objectContaining({
        message_type: "message",
        content: expect.objectContaining({ text: "I recovered and finished the request." }),
      }),
    );
    // The failure identity is internal provider metadata, never transcript content.
    const toolResults = result.events.filter((event) => event.message_type === "tool_result");
    expect(toolResults.length).toBeGreaterThan(0);
    for (const toolResult of toolResults) expect(toolResult.content).not.toHaveProperty("failure");
  });

  test("lets Codex recover after the same unclassified failure twice", async () => {
    const provider = fakeProvider("codex", () =>
      normalizedEvents([
        { type: "tool_result", toolUseId: "one", output: { error: "Request timed out" }, isError: true },
        { type: "tool_result", toolUseId: "two", output: { error: "Request timed out" }, isError: true },
        { type: "session.completed" },
      ]),
    );
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "preserve unclassified provider behavior",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
    });
    const events = await drain(turn.events);
    expect((await turn.done).error).toBeNull();
    expect(events.some((event) => event.content.type === "lifecycle")).toBe(false);
  });

  test("surfaces a Fusion child's dirty files + failed status in the root synthesis prompt", async () => {
    const w = fakeWatcher();
    const root = fakeQuery([initMsg("root-session"), assistantText("final answer"), resultSuccess("root-session")]);
    const registry = fakeProviderRegistry({
      codex: fakeProvider("codex", () =>
        normalizedEvents([
          { type: "session.started", provider: "codex", providerSessionId: "c1", model: "gpt-5-codex" },
          { type: "file_write", path: "src/app.ts", size: 12, mimeType: "text/typescript", deletedAt: null },
          { type: "session.error", message: "child crashed mid-edit", recoverable: false },
        ]),
      ),
    });

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "@codex fix the bug",
      abortSignal: new AbortController().signal,
      queryFn: root.queryFn,
      watcherFactory: w.factory,
      agentProviderRegistry: registry,
    });

    const events = await drain(turn.events);
    await turn.done;

    // The child file_write reaches the parent stream tagged with the child id.
    const fileWrites = events.filter((event) => event.message_type === "file_write");
    expect(fileWrites.some((event) => event.subagent_id?.startsWith("codex-"))).toBe(true);

    const rootPrompt = String(root.prompts[0]);
    expect(rootPrompt).toContain("Status: failed");
    expect(rootPrompt).toContain("Files left dirty after this proposal: src/app.ts");
    expect(rootPrompt).toContain("Error: child crashed mid-edit");
  });

  test("threads the parent turn's sandbox + proxy token into Fusion child runs (AGENTS.md § Conditional gotchas)", async () => {
    // The child MUST run inside the same Vercel sandbox as the root so it stays
    // in the egress/billing boundary and so Codex never nests its own sandbox on
    // the host worker. Without the handle the child takes the host path and
    // @codex dies with "No permissions to create a new namespace" in prod Docker.
    const w = fakeWatcher();
    const root = fakeQuery([initMsg("root-session"), assistantText("final answer"), resultSuccess("root-session")]);
    const childSandboxes: ProviderRunOpts["sandbox"][] = [];
    const childProxyTokens: Array<string | undefined> = [];
    const childCwds: string[] = [];
    const registry = fakeProviderRegistry({
      codex: fakeProvider("codex", (opts) => {
        childSandboxes.push(opts.sandbox);
        childProxyTokens.push(opts.sandboxProxyToken);
        childCwds.push(opts.cwd);
        return normalizedEvents([
          { type: "message", role: "assistant", text: "codex answer", model: "gpt-5-codex" },
          { type: "session.completed" },
        ]);
      }),
    });
    // The read-only proposer is isolated in a throwaway copy seeded THROUGH this
    // sandbox (so it shares the microVM but cannot mutate the shared artifact),
    // so the handle must answer runCommand. Records the seed for the assertion.
    const seedCommands: string[][] = [];
    const fakeSandbox = {
      id: "sandbox-1",
      async runCommand(cmd: string, args: string[]) {
        seedCommands.push([cmd, ...args]);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    } as unknown as ProviderRunOpts["sandbox"];

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "@codex review this",
      abortSignal: new AbortController().signal,
      queryFn: root.queryFn,
      watcherFactory: w.factory,
      agentProviderRegistry: registry,
      sandbox: fakeSandbox,
      sandboxProxyToken: "proxy-token-xyz",
    });

    await drain(turn.events);
    await turn.done;

    expect(childSandboxes).toEqual([fakeSandbox]);
    expect(childProxyTokens).toEqual(["proxy-token-xyz"]);
    // The proposer runs in an isolated copy under /tmp, NOT the shared task cwd.
    expect(childCwds[0]).toStartWith("/tmp/somic-fusion-");
    expect(childCwds[0]).not.toBe(taskCwd);
    // Seeded by the no-follow Drive walker from the shared cwd, never `cp -a`.
    const seed = seedCommands.find((argv) => argv.includes("seed"));
    // The VM bounds the copy itself: `timeout -k 1 240 /usr/bin/python3 …`.
    expect(seed?.slice(0, 5)).toEqual(["/usr/bin/timeout", "-k", "1", "240", "/usr/bin/python3"]);
    // `seed PARENT DST RESERVE`: the copy keeps the 1 GiB chat-start floor free; no ignore rules outside a project VM turn.
    expect(seed?.slice(-4)).toEqual([taskCwd, "seed", childCwds[0] ?? "", String(1024 ** 3)]);
    expect(seedCommands.some((argv) => argv.join(" ").includes("cp -a"))).toBe(false);
  });

  test("forwards each settled Fusion child's usage to onAgentCallUsage for billing", async () => {
    const w = fakeWatcher();
    const root = fakeQuery([initMsg("root-session"), assistantText("final answer"), resultSuccess("root-session")]);
    const childUsages: AgentCallChildUsage[] = [];
    const liveChildUsages: AgentCallChildUsage[] = [];
    const registry = fakeProviderRegistry({
      codex: fakeProvider("codex", () =>
        normalizedEvents([
          { type: "session.started", provider: "codex", providerSessionId: "c1", model: "gpt-5-codex" },
          { type: "usage.delta", usage: { inputTokens: 5, outputTokens: 2 }, model: "gpt-5-codex" },
          { type: "message", role: "assistant", text: "codex answer", model: "gpt-5-codex" },
          {
            type: "session.completed",
            usage: { inputTokens: 11, outputTokens: 4 },
            costUsd: 0.03,
            model: "gpt-5-codex",
          },
        ]),
      ),
    });

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "@codex review this",
      abortSignal: new AbortController().signal,
      queryFn: root.queryFn,
      watcherFactory: w.factory,
      agentProviderRegistry: registry,
      turnMessageId: "durable-message-1",
      onAgentCallUsage: (usage) => childUsages.push(usage),
      onAgentCallUsageDelta: (usage) => liveChildUsages.push(usage),
    });

    await drain(turn.events);
    await turn.done;

    expect(childUsages).toHaveLength(1);
    expect(childUsages[0]).toMatchObject({
      billingOccurrenceKey: "fusion:durable-message-1:tag:0:codex",
      provider: "codex",
      model: "gpt-5-codex",
      inputTokens: 11,
      outputTokens: 4,
      costUsd: 0.03,
    });
    expect(childUsages[0]?.occurrenceId).toMatch(/^codex-/);
    expect(liveChildUsages).toHaveLength(1);
    expect(liveChildUsages[0]).toMatchObject({
      provider: "codex",
      model: "gpt-5-codex",
      inputTokens: 5,
      outputTokens: 2,
    });
    expect(liveChildUsages[0]?.occurrenceId).toMatch(/^codex-/);
  });

  test("hands a Fusion child that reported no usage to onAgentCallUnreportedUsage with its own transcript", async () => {
    const root = fakeQuery([initMsg("root-session"), assistantText("final answer"), resultSuccess("root-session")]);
    const childUsages: AgentCallChildUsage[] = [];
    const unreported: AgentCallChildUnreportedUsage[] = [];
    // The @codex child runs on Cursor and ends before Cursor's `result`: no usage at all.
    const registry = fakeProviderRegistry({
      codex: fakeProvider("codex", () => {
        throw new Error("the route sends this child to Cursor");
      }),
      cursor: fakeProvider("cursor", () =>
        normalizedEvents([
          { type: "session.started", provider: "cursor", providerSessionId: "k1", model: "cursor/gpt-5.5" },
          { type: "message", role: "assistant", text: "cursor answer", model: "cursor/gpt-5.5" },
          { type: "session.error", message: "cursor-agent exited with code 1", recoverable: false },
        ]),
      ),
    });

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "@codex review this",
      abortSignal: new AbortController().signal,
      queryFn: root.queryFn,
      watcherFactory: fakeWatcher().factory,
      agentProviderRegistry: registry,
      turnMessageId: "durable-message-1",
      resolveAgentCallExecutionRoute: async (route) => ({
        requestedProvider: route.requestedProvider,
        effectiveProvider: "cursor",
        effectiveModel: "cursor/gpt-5.5",
        reason: "cursor",
      }),
      onAgentCallUsage: (usage) => childUsages.push(usage),
      onAgentCallUnreportedUsage: (usage) => unreported.push(usage),
    });

    await drain(turn.events);
    await turn.done;

    expect(childUsages).toEqual([]);
    expect(unreported).toHaveLength(1);
    expect(unreported[0]).toMatchObject({
      billingOccurrenceKey: "fusion:durable-message-1:tag:0:codex",
      provider: "cursor",
      model: "cursor/gpt-5.5",
    });
    // The child's prompt, then its one reply.
    expect(unreported[0]?.transcript.rows.map((row) => [row.role, row.messageType])).toEqual([
      ["user", "message"],
      ["assistant", "message"],
    ]);
  });

  test("refuses Fusion with only onAgentCallUnreportedUsage and no durable turn message id, before any child runs", async () => {
    const root = fakeQuery([initMsg("root-session"), assistantText("final answer"), resultSuccess("root-session")]);
    let childRuns = 0;
    const registry = fakeProviderRegistry({
      codex: fakeProvider("codex", () => {
        childRuns += 1;
        return normalizedEvents([{ type: "message", role: "assistant", text: "codex answer", model: "gpt-5-codex" }]);
      }),
    });

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "@codex review this",
      abortSignal: new AbortController().signal,
      queryFn: root.queryFn,
      watcherFactory: fakeWatcher().factory,
      agentProviderRegistry: registry,
      // An estimate is keyed by the turn's message, so without one there is nowhere to record it.
      onAgentCallUnreportedUsage: () => undefined,
    });

    const seen = JSON.stringify(await drain(turn.events));
    await turn.done.catch(() => undefined);
    expect(childRuns).toBe(0);
    expect(seen).toContain("Fusion usage callbacks require durable turn message identity");
  });

  test("keeps Fusion billing identity stable across replay while distinguishing duplicate tags by position", async () => {
    const run = async (): Promise<AgentCallChildUsage[]> => {
      const root = fakeQuery([initMsg("root-session"), assistantText("final answer"), resultSuccess("root-session")]);
      const childUsages: AgentCallChildUsage[] = [];
      const registry = fakeProviderRegistry({
        codex: fakeProvider("codex", () =>
          normalizedEvents([
            { type: "message", role: "assistant", text: "codex answer", model: "gpt-5-codex" },
            {
              type: "session.completed",
              usage: { inputTokens: 11, outputTokens: 4 },
              costUsd: 0.03,
              model: "gpt-5-codex",
            },
          ]),
        ),
      });
      const turn = runAgentTurn({
        sessionId: SESSION_ID,
        turnMessageId: "durable-message-1",
        sdkSessionId: null,
        cwd: taskCwd,
        prompt: "@codex @codex compare these",
        abortSignal: new AbortController().signal,
        queryFn: root.queryFn,
        watcherFactory: fakeWatcher().factory,
        agentProviderRegistry: registry,
        onAgentCallUsage: (usage) => childUsages.push(usage),
      });

      await drain(turn.events);
      await turn.done;
      return childUsages;
    };

    const firstDelivery = await run();
    const replayedDelivery = await run();
    const billingKeys = (usages: AgentCallChildUsage[]) => usages.map((usage) => usage.billingOccurrenceKey).sort();

    expect(billingKeys(firstDelivery)).toEqual([
      "fusion:durable-message-1:tag:0:codex",
      "fusion:durable-message-1:tag:7:codex",
    ]);
    expect(billingKeys(replayedDelivery)).toEqual(billingKeys(firstDelivery));
    expect(replayedDelivery.map((usage) => usage.occurrenceId)).not.toEqual(
      firstDelivery.map((usage) => usage.occurrenceId),
    );
  });

  test("workspace prompt includes worker runtime capability preflight guidance", async () => {
    const w = fakeWatcher();
    const q = fakeQuery([initMsg(), resultSuccess()]);
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "convert the attached pdf",
      abortSignal: new AbortController().signal,
      queryFn: q.queryFn,
      watcherFactory: w.factory,
      runtimeCapabilityPrompt:
        "Runtime capabilities (worker preflight):\n- node: missing — Do not call node or npm; use Bun-native commands instead.\n- pdfinfo: available (pdfinfo 24.02.0)",
    });

    await drain(turn.events);
    await turn.done;

    expect(String(q.prompts[0])).toContain("Runtime capabilities (worker preflight):");
    expect(String(q.prompts[0])).toContain("node: missing");
    expect(String(q.prompts[0])).toContain("Do not call node or npm");
    expect(String(q.prompts[0])).toContain("pdfinfo: available");
    expect(String(q.prompts[0])).toContain("<user_request>\nconvert the attached pdf\n</user_request>");
  });

  test("workspace prompt receives the actor-authorized saved Skill catalog state", async () => {
    const w = fakeWatcher();
    const q = fakeQuery([initMsg(), resultSuccess()]);
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "Use my Launch QA skill",
      abortSignal: new AbortController().signal,
      queryFn: q.queryFn,
      watcherFactory: w.factory,
      savedSkillCatalogStatus: "ready",
    });

    await drain(turn.events);
    await turn.done;

    expect(String(q.prompts[0])).toContain("studio-saved-skill-catalog/catalog.json");
    expect(String(q.prompts[0])).toContain("MUST read the catalog");
  });

  test("workspace prompt advertises installed Agent Tools by concrete MCP name", async () => {
    const w = fakeWatcher();
    const q = fakeQuery([initMsg(), resultSuccess()]);
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "test Ordinal Tool connection",
      abortSignal: new AbortController().signal,
      queryFn: q.queryFn,
      watcherFactory: w.factory,
      allowedTools: [
        "Read",
        "mcp__tool_ordinal__ordinal_get_workspace_context",
        "mcp__tool_ordinal__ordinal_search_content",
      ],
      mcpServers: { tool_ordinal: { type: "http", url: "https://ordinal.example.test/mcp" } },
    });

    await drain(turn.events);
    await turn.done;

    expect(String(q.prompts[0])).toContain("Installed Agent Tools available this turn");
    expect(String(q.prompts[0])).toContain("Ordinal (`tool_ordinal`)");
    expect(String(q.prompts[0])).toContain("mcp__tool_ordinal__ordinal_get_workspace_context");
    expect(String(q.prompts[0])).toContain("do not test it by looking for a local CLI");
  });

  test("sums per-inference usage across the turn instead of trusting the final result (prod 2026-05-27)", async () => {
    // Two inferences each bill separately; the SDK `result` usage reflects only
    // the last one, so a multi-inference turn must SUM the per-message usage.
    const w = fakeWatcher();
    const q = fakeQuery([
      initMsg(),
      assistantTextWithUsage("step 1", {
        input_tokens: 5,
        output_tokens: 1000,
        cache_creation_input_tokens: 200,
        cache_read_input_tokens: 400000,
      }),
      assistantTextWithUsage("step 2", {
        input_tokens: 7,
        output_tokens: 2000,
        cache_creation_input_tokens: 300,
        cache_read_input_tokens: 800000,
      }),
      // The final result drastically undercounts (the prod bug): just the tail.
      resultSuccess("sdk-sess-abc", { input_tokens: 7, output_tokens: 50, cache_read_input_tokens: 10 }),
    ]);
    const ac = new AbortController();
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "go",
      abortSignal: ac.signal,
      queryFn: q.queryFn,
      watcherFactory: w.factory,
    });
    await drain(turn.events);
    const done = await turn.done;
    // Summed across both inferences, NOT the tiny final result.
    expect(done.usage).toMatchObject({
      inputTokens: 12,
      outputTokens: 3000,
      cacheCreationInputTokens: 500,
      cacheReadInputTokens: 1200000,
    });
    // Cost dropped to undefined so the aggregator prices the true summed tokens
    // (the SDK result cost undercounts a long turn).
    expect(done.usage?.costUsd).toBeUndefined();
  });

  test("watcher events interleave with SDK events in queue order", async () => {
    const w = fakeWatcher();
    const messages: SDKMessage[] = [initMsg(), assistantText("first"), assistantText("second"), resultSuccess()];
    const q = fakeQuery(messages);
    const ac = new AbortController();

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: ac.signal,
      queryFn: q.queryFn,
      watcherFactory: w.factory,
    });

    // Emit a file_write half-way through; pull events incrementally so we
    // can assert ordering.
    const collected: AgentEventEnvelope[] = [];
    const it = turn.events;
    const first = await it.next();
    if (!first.done) collected.push(first.value);
    expect(first.done).toBe(false);
    w.emit("index.html", 1024);
    const more: AgentEventEnvelope[] = [];
    for await (const e of it) more.push(e);
    collected.push(...more);

    const fileWriteEvents = collected.filter((e) => e.message_type === "file_write");
    expect(fileWriteEvents).toHaveLength(1);
    expect(fileWriteEvents[0]?.content).toMatchObject({
      type: "file_write",
      path: "index.html",
      size: 1024,
    });

    // The seq numbers must be strictly increasing across the merged stream.
    const seqs = collected.map((e) => e.seq);
    for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1] as number);

    const done = await turn.done;
    expect(done.touchedFiles).toEqual([{ path: "index.html", deleted: false }]);
    expect(w.stops).toBe(1);
  });


  test("keeps a successful native Write in the touched manifest when the watcher sees only its temp file", async () => {
    const provider: AgentProvider = {
      id: "claude",
      run() {
        async function* events(): AsyncIterable<NormalizedEvent> {
          yield { type: "session.started", provider: "claude", providerSessionId: "write-fallback" };
          yield {
            type: "tool_use",
            toolName: "Write",
            toolUseId: "write-1",
            input: { file_path: "/workspace/project/report.md", content: "done" },
          };
          yield { type: "tool_result", toolUseId: "write-1", output: "created", isError: false };
          yield { type: "session.completed" };
        }
        return { events: events(), async interrupt() {} };
      },
    };
    const watcher = fakeWatcher();
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: "/workspace/project",
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: watcher.factory,
    });

    watcher.emit("report.md.tmp.1", 0, new Date().toISOString());
    await drain(turn.events);

    expect((await turn.done).touchedFiles).toContainEqual({
      path: "report.md",
      deleted: false,
      writtenSha256: [expect.any(String)],
    });
  });

  test("successful turn.done waits for one workspace watcher cleanup", async () => {
    const watcher = deferredWatcher();
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      queryFn: fakeQuery([initMsg(), resultSuccess()]).queryFn,
      watcherFactory: watcher.factory,
    });

    await expectDoneToAwaitWatcherStop(turn, () => drain(turn.events), watcher);
  });

  test("failed turn.done waits for one workspace watcher cleanup", async () => {
    const watcher = deferredWatcher();
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      queryFn: fakeQuery([initMsg()], { throwAfter: 1 }).queryFn,
      watcherFactory: watcher.factory,
    });

    await expectDoneToAwaitWatcherStop(turn, () => drain(turn.events), watcher);
  });

  test("consumer-close turn.done waits for one workspace watcher cleanup", async () => {
    const watcher = deferredWatcher();
    const provider: AgentProvider = {
      id: "claude",
      run() {
        async function* events(): AsyncIterable<NormalizedEvent> {
          yield { type: "session.started", provider: "claude", providerSessionId: "consumer-close-cleanup" };
          await new Promise<never>(() => undefined);
        }
        return {
          events: events(),
          async interrupt() {},
        };
      },
    };
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: watcher.factory,
    });
    const iterator = turn.events;
    await iterator.next();

    await expectDoneToAwaitWatcherStop(turn, () => iterator.return(), watcher);
  });

  test("SDK error appears in done without settling the worker-owned lifecycle", async () => {
    const w = fakeWatcher();
    const q = fakeQuery([initMsg(), assistantText("partial")], { throwAfter: 2 });
    const ac = new AbortController();

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: ac.signal,
      queryFn: q.queryFn,
      watcherFactory: w.factory,
    });

    const events = await drain(turn.events);
    expect(events.map((event) => event.message_type)).toEqual(["lifecycle", "message", "error"]);
    expect(events.at(-1)?.content).toMatchObject({
      type: "error",
      message: "sdk explode",
      recoverable: true,
    });

    const done = await turn.done;
    expect(done.error?.message).toBe("sdk explode");
  });

  test("keeps redacted sandbox diagnostics in the persisted error envelope", async () => {
    const provider = fakeProvider("codex", () =>
      (async function* () {
        yield { type: "session.started", provider: "codex", providerSessionId: null } as const;
        throw new Error(
          "Detached sandbox command log stream failed\n\nSandbox diagnostics:\nproxy failed with [REDACTED_SK] and Bearer [REDACTED]",
        );
      })(),
    );
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: fakeWatcher().factory,
    });

    const events = await drain(turn.events);
    const persistedError = events.at(-1);
    expect(persistedError).toMatchObject({
      message_type: "error",
      content: {
        type: "error",
        message: expect.stringContaining("Sandbox diagnostics:\nproxy failed with [REDACTED_SK]"),
      },
    });
    expect(JSON.stringify(persistedError)).not.toContain("sk-real-secret");
    expect(JSON.stringify(persistedError)).not.toContain("sbx_secret_token");
  });


  test("abortSignal triggers stream.interrupt and watcher.stop", async () => {
    const w = fakeWatcher();
    const q = fakeQuery([
      initMsg(),
      assistantText("first"),
      assistantText("second"),
      assistantText("third"),
      resultSuccess(),
    ]);
    const ac = new AbortController();

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: ac.signal,
      queryFn: q.queryFn,
      watcherFactory: w.factory,
    });

    const it = turn.events;
    await it.next(); // lifecycle:running
    await it.next(); // first message
    ac.abort();
    const interrupted = await it.next();
    expect(interrupted.done).toBe(true);
    const done = await turn.done;
    expect(q.interrupted).toBe(true);
    expect(done.error).toBeNull();
    expect(done.settlement).toEqual({
      productOutcome: "not_settled",
      safetyGuardOutcome: "interrupted",
      providerOperational: { observed: true, runStarted: true, failureKind: null },
    });
    expect(w.stops).toBe(1);
  });

  /**
   * Why the claude sandbox lane needs a terminal-ambiguity fence at all. A stream
   * that ends with no terminal event settles `not_settled` with a CLEAR safety
   * guard: `agent-worker.ts` then writes the ordinary idle status (only an error
   * or an interrupt moves it), and `agent-turn-execution.ts` commits a deferred
   * assistant reply only for `completed` — so the user gets a turn that ends
   * silently and an answer that does not survive a reload. The pair below is the
   * settlement difference the fence's recoverable error buys.
   */
  test("a provider stream that ends without a terminal event settles unsettled, never failed", async () => {
    const w = fakeWatcher();
    const provider = fakeProvider("claude", () =>
      normalizedEvents([{ type: "message", role: "assistant", text: "half an answer" }]),
    );

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: w.factory,
    });

    await drain(turn.events);
    const done = await turn.done;
    expect(done.error).toBeNull();
    expect(done.settlement).toEqual({
      productOutcome: "not_settled",
      safetyGuardOutcome: "clear",
      providerOperational: { observed: true, runStarted: true, failureKind: null },
    });
  });

  test("the same stream closed by a recoverable adapter fence settles as a failed turn", async () => {
    const w = fakeWatcher();
    const provider = fakeProvider("claude", () =>
      normalizedEvents([
        { type: "message", role: "assistant", text: "half an answer" },
        // The shape the claude sandbox lane's clean-exit fence emits.
        { type: "session.error", message: "outcome cannot be confirmed", recoverable: true },
      ]),
    );

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: w.factory,
    });

    const events = await drain(turn.events);
    expect(events.some((event) => event.message_type === "error")).toBe(true);
    const done = await turn.done;
    expect(done.settlement).toEqual({
      productOutcome: "failed",
      safetyGuardOutcome: "clear",
      providerOperational: { observed: true, runStarted: true, failureKind: null },
    });
  });




  // Sibling-parity regression (AGENTS.md: a provider-specific bug must prove every
  // registered adapter sharing the contract). The idle deadline is the worker's own
  // timer, not adapter evidence, so the cause it records cannot depend on which
  // provider was streaming. It used to be written for `cursor` alone, which sent an
  // identical give-up into the admin dashboard's `other` bucket everywhere else.
  for (const providerId of ["claude", "codex", "opencode"] as const) {
    test(`idle timeout records no_progress for ${providerId}, not only cursor`, async () => {
      const w = fakeWatcher();
      const ac = new AbortController();
      const provider = {
        id: providerId,
        run() {
          async function* events() {
            yield {
              type: "session.started" as const,
              provider: providerId,
              providerSessionId: `sdk-sess-${providerId}`,
            };
            await new Promise<never>(() => undefined);
          }
          return {
            events: events(),
            async interrupt() {
              // The deadline ends this turn; the test asserts the recorded cause.
            },
          };
        },
      } satisfies AgentProvider;

      const turn = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: null,
        cwd: taskCwd,
        prompt: "build a landing page",
        abortSignal: ac.signal,
        provider,
        watcherFactory: w.factory,
        idleTimeoutMs: 20,
      });

      await drain(turn.events);
      const done = await turn.done;

      expect(done.error?.message).toContain("no progress");
      expect(done.settlement.providerOperational).toEqual({
        observed: true,
        runStarted: true,
        failureKind: "no_progress",
      });
    });
  }

  test("consumer shutdown kills the provider before done resolves", async () => {
    const order: string[] = [];
    const provider: AgentProvider = {
      id: "claude",
      run() {
        async function* events(): AsyncIterable<NormalizedEvent> {
          yield { type: "session.started", provider: "claude", providerSessionId: "consumer-close" };
          await new Promise<never>(() => undefined);
        }
        return {
          events: events(),
          async interrupt() {
            order.push("interrupt:start");
            await Bun.sleep(1);
            order.push("interrupt:end");
          },
        };
      },
    };
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: fakeWatcher().factory,
    });
    const iterator = turn.events;
    await iterator.next();
    await iterator.return();
    await turn.done;
    order.push("done");
    expect(order).toEqual(["interrupt:start", "interrupt:end", "done"]);
  });

  test("provider progress events reset the idle timeout without persisting transcript rows", async () => {
    const w = fakeWatcher();
    const ac = new AbortController();
    let interrupted = false;
    const provider = {
      id: "claude" as const,
      run() {
        async function* events() {
          yield { type: "session.started" as const, provider: "claude" as const, providerSessionId: "sdk-progress" };
          await sleep(10);
          yield { type: "progress" as const };
          await sleep(10);
          yield { type: "message" as const, role: "assistant" as const, text: "done after retry" };
          yield { type: "session.completed" as const, model: "claude-opus-4-8" };
        }
        return {
          events: events(),
          async interrupt() {
            interrupted = true;
          },
        };
      },
    } satisfies AgentProvider;

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: ac.signal,
      provider,
      watcherFactory: w.factory,
      idleTimeoutMs: 15,
    });

    const events = await drain(turn.events);
    const done = await turn.done;

    expect(events.map((event) => event.message_type)).toEqual(["lifecycle", "message"]);
    expect(done.error).toBeNull();
    expect(interrupted).toBe(false);
  });

  // Sub-agent tool calls are scoped to their owner: a child that ends mid-tool
  // must not hold the root's idle timer off, and two children reusing one id
  // must not close each other's call.
  const subagentToolCases: Array<{ name: string; events: NormalizedEvent[]; aborts: boolean }> = [
    {
      name: "a Fusion child that ends with a tool still open releases the idle timer",
      events: [
        { type: "tool_use", toolName: "Bash", toolUseId: "item_0", input: {}, subagentId: "child-a" },
        { type: "subagent.completed", subagentId: "child-a", agentName: "" },
      ],
      aborts: true,
    },
    {
      name: "a Claude Task that returns releases its inner tool calls",
      events: [
        { type: "tool_use", toolName: "Task", toolUseId: "toolu_task", input: {} },
        { type: "tool_use", toolName: "Bash", toolUseId: "toolu_inner", input: {}, subagentId: "toolu_task" },
        { type: "tool_result", toolUseId: "toolu_task", output: "done", isError: false },
      ],
      aborts: true,
    },
    {
      name: "two children reusing one tool id keep each other's call open",
      events: [
        { type: "tool_use", toolName: "Bash", toolUseId: "item_0", input: {}, subagentId: "child-a" },
        { type: "tool_use", toolName: "Bash", toolUseId: "item_0", input: {}, subagentId: "child-b" },
        { type: "tool_result", toolUseId: "item_0", output: "ok", isError: false, subagentId: "child-a" },
      ],
      aborts: false,
    },
  ];
  for (const subagentCase of subagentToolCases) {
    test(subagentCase.name, async () => {
      const ac = new AbortController();
      let interrupted = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const provider = {
        id: "claude" as const,
        run() {
          async function* events() {
            yield { type: "session.started" as const, provider: "claude" as const, providerSessionId: "sdk-sub" };
            for (const event of subagentCase.events) yield event;
            await gate;
          }
          return {
            events: events(),
            async interrupt() {
              interrupted = true;
              release();
            },
          };
        },
      } satisfies AgentProvider;
      const turn = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: null,
        cwd: taskCwd,
        prompt: "p",
        abortSignal: ac.signal,
        provider,
        watcherFactory: fakeWatcher().factory,
        idleTimeoutMs: 20,
      });
      const eventsPromise = drain(turn.events);
      await sleep(120);
      const abortedByIdle = interrupted;
      ac.abort();
      await eventsPromise;
      const done = await turn.done;
      expect(abortedByIdle).toBe(subagentCase.aborts);
      if (subagentCase.aborts) expect(done.error?.message).toContain("no progress");
    });
  }

  test("two children reusing one tool id keep their own result linkage", async () => {
    const provider = fakeProvider("claude", () =>
      normalizedEvents([
        { type: "session.started", provider: "claude", providerSessionId: "sdk-reuse" },
        { type: "tool_use", toolName: "Bash", toolUseId: "item_0", input: {}, subagentId: "child-a" },
        { type: "tool_use", toolName: "Bash", toolUseId: "item_0", input: {}, subagentId: "child-b" },
        { type: "tool_result", toolUseId: "item_0", output: "a", isError: false, subagentId: "child-a" },
        { type: "tool_result", toolUseId: "item_0", output: "b", isError: false, subagentId: "child-b" },
        { type: "session.completed", model: "claude-opus-4-8" },
      ]),
    );
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: fakeWatcher().factory,
    });
    const events = await drain(turn.events);
    await turn.done;
    const useBySubagent = new Map(
      events.filter((event) => event.message_type === "tool_use").map((event) => [event.subagent_id, event.id]),
    );
    const results = events.filter((event) => event.message_type === "tool_result");
    expect(results.map((event) => event.parent_id)).toEqual([
      useBySubagent.get("child-a") ?? "missing-a",
      useBySubagent.get("child-b") ?? "missing-b",
    ]);
  });

  test("idle timeout still fires after the tool result returns and the provider goes silent", async () => {
    const w = fakeWatcher();
    const ac = new AbortController();
    let interrupted = false;
    const provider = {
      id: "claude" as const,
      run() {
        async function* events() {
          yield { type: "session.started" as const, provider: "claude" as const, providerSessionId: "sdk-hang2" };
          yield {
            type: "tool_use" as const,
            toolName: "mcp__imagegen__generate_image",
            toolUseId: "toolu_done",
            input: { prompt: "x" },
          };
          // Tool finished — no tool is in flight anymore, so the idle timeout
          // is armed again.
          yield { type: "tool_result" as const, toolUseId: "toolu_done", output: "images/x.png", isError: false };
          await new Promise<never>(() => undefined);
        }
        return {
          events: events(),
          async interrupt() {
            interrupted = true;
          },
        };
      },
    } satisfies AgentProvider;

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: ac.signal,
      provider,
      watcherFactory: w.factory,
      idleTimeoutMs: 20,
    });

    const events = await drain(turn.events);
    const done = await turn.done;

    expect(events.map((event) => event.message_type)).toEqual(["lifecycle", "tool_use", "tool_result", "error"]);
    expect((events.at(-1)?.content as { message?: string }).message).toContain("no progress");
    expect(done.error?.message).toContain("no progress");
    expect(interrupted).toBe(true);
  });

  test("a tool_use re-emitted for the same id does not hold the idle timer off", async () => {
    const w = fakeWatcher();
    const ac = new AbortController();
    let interrupted = false;
    const provider = {
      id: "codex" as const,
      run() {
        async function* events() {
          yield { type: "session.started" as const, provider: "codex" as const, providerSessionId: "sdk-codex" };
          // Codex emits item.started + item.updated for one tool call → two tool_use
          // events with the SAME id, then one tool_result. A counter would drift to
          // +1 and never re-arm the timer; the id Set clears on the single result.
          yield {
            type: "tool_use" as const,
            toolName: "command_execution",
            toolUseId: "item_1",
            input: { command: "ls" },
          };
          yield {
            type: "tool_use" as const,
            toolName: "command_execution",
            toolUseId: "item_1",
            input: { command: "ls" },
          };
          yield { type: "tool_result" as const, toolUseId: "item_1", output: "ok", isError: false };
          await new Promise<never>(() => undefined);
        }
        return {
          events: events(),
          async interrupt() {
            interrupted = true;
          },
        };
      },
    } satisfies AgentProvider;

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: ac.signal,
      provider,
      watcherFactory: w.factory,
      idleTimeoutMs: 20,
    });

    const events = await drain(turn.events);
    const done = await turn.done;

    // No tool is outstanding after the single tool_result, so the idle timeout
    // fires; a drifted counter would read 1 here and hang until Stop.
    expect(done.error?.message).toContain("no progress for 20ms");
    expect(events.at(-1)?.content).toMatchObject({ type: "error", recoverable: true });
    expect(interrupted).toBe(true);
  });

  test("startSeq seeds the per-turn counter so SSE resume works", async () => {
    const w = fakeWatcher();
    const q = fakeQuery([initMsg(), assistantText("hello"), resultSuccess()]);
    const ac = new AbortController();

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: ac.signal,
      startSeq: 42,
      queryFn: q.queryFn,
      watcherFactory: w.factory,
    });

    const events = await drain(turn.events);
    expect(events[0]?.seq).toBe(43);
    await turn.done;
  });

  test("final usage prefers provider-supplied completed model over input model", async () => {
    const w = fakeWatcher();
    const ac = new AbortController();
    const provider = {
      id: "codex" as const,
      run() {
        async function* events() {
          yield {
            type: "session.completed" as const,
            model: "gpt-5-codex",
            usage: { inputTokens: 8, outputTokens: 5, cacheReadInputTokens: 2 },
          };
        }
        return { events: events(), interrupt: async () => undefined };
      },
    };

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: ac.signal,
      provider,
      watcherFactory: w.factory,
      model: "claude-opus-4-7",
    });

    const events = await drain(turn.events);
    const done = await turn.done;
    expect(events).toHaveLength(0);
    expect(done).toMatchObject({
      usage: {
        model: "gpt-5-codex",
        inputTokens: 8,
        outputTokens: 5,
        cacheReadInputTokens: 2,
      },
    });
    expect(done.usage?.costUsd).toBeUndefined();
  });

  test("trusts SDK costUsd on a single-inference turn", async () => {
    const w = fakeWatcher();
    const ac = new AbortController();
    const provider = {
      id: "claude" as const,
      run() {
        async function* events() {
          yield {
            type: "usage.delta" as const,
            usage: { inputTokens: 100, outputTokens: 50 },
            model: "claude-opus-4-7",
          };
          yield {
            type: "session.completed" as const,
            model: "claude-opus-4-7",
            costUsd: 0.42,
            usage: { inputTokens: 100, outputTokens: 50 },
          };
        }
        return { events: events(), interrupt: async () => undefined };
      },
    };
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: ac.signal,
      provider,
      watcherFactory: w.factory,
    });
    await drain(turn.events);
    const done = await turn.done;
    expect(done.usage?.costUsd).toBe(0.42);
  });



  test("drops SDK costUsd on a multi-inference turn (recompute from summed tokens)", async () => {
    const w = fakeWatcher();
    const ac = new AbortController();
    const provider = {
      id: "claude" as const,
      run() {
        async function* events() {
          yield {
            type: "usage.delta" as const,
            usage: { inputTokens: 100, outputTokens: 50 },
            model: "claude-opus-4-7",
          };
          yield {
            type: "usage.delta" as const,
            usage: { inputTokens: 200, outputTokens: 70 },
            model: "claude-opus-4-7",
          };
          yield {
            type: "session.completed" as const,
            model: "claude-opus-4-7",
            costUsd: 0.01,
            usage: { inputTokens: 200, outputTokens: 70 },
          };
        }
        return { events: events(), interrupt: async () => undefined };
      },
    };
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: ac.signal,
      provider,
      watcherFactory: w.factory,
    });
    await drain(turn.events);
    const done = await turn.done;
    // Two inferences → SDK cost dropped; tokens summed for the aggregator to price.
    expect(done.usage?.costUsd).toBeUndefined();
    expect(done.usage?.inputTokens).toBe(300);
    expect(done.usage?.outputTokens).toBe(120);
  });

  test("sums OpenCode's per-step provider cost when completion has no aggregate cost", async () => {
    const w = fakeWatcher();
    const ac = new AbortController();
    const provider = {
      id: "opencode" as const,
      run() {
        async function* events() {
          yield {
            type: "usage.delta" as const,
            usage: { inputTokens: 100, outputTokens: 10 },
            costUsd: 0.0074304,
            model: "z-ai/glm-5.2",
          };
          yield {
            type: "usage.delta" as const,
            usage: { inputTokens: 200, outputTokens: 20 },
            costUsd: 0.002,
            model: "z-ai/glm-5.2",
          };
          yield { type: "session.completed" as const, model: "z-ai/glm-5.2" };
        }
        return { events: events(), interrupt: async () => undefined };
      },
    };
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: ac.signal,
      provider,
      watcherFactory: w.factory,
    });
    await drain(turn.events);
    const done = await turn.done;

    expect(done.usage).toMatchObject({
      model: "z-ai/glm-5.2",
      inputTokens: 300,
      outputTokens: 30,
      costUsd: 0.0094304,
    });
  });

  test("dedupes duplicated usage deltas and rescues output from the SDK result (0.3.x)", async () => {
    // claude-agent-sdk 0.3.x re-emits the SAME inference's usage 2-3x and the
    // streaming deltas under-report output. Blindly summing them over-counts
    // (verified 2026-06-14: the summed cost was ~1.5x the billed one). Dedupe duplicates,
    // then take per-field max(deduped deltas, SDK result) — result rescues output.
    const w = fakeWatcher();
    const ac = new AbortController();
    const dupA = { inputTokens: 100, outputTokens: 2, cacheCreationInputTokens: 500, cacheReadInputTokens: 0 };
    const dupB = { inputTokens: 2, outputTokens: 5, cacheCreationInputTokens: 100, cacheReadInputTokens: 600 };
    const provider = {
      id: "claude" as const,
      run() {
        async function* events() {
          yield { type: "usage.delta" as const, usage: dupA, model: "claude-opus-4-8" };
          yield { type: "usage.delta" as const, usage: dupA, model: "claude-opus-4-8" };
          yield { type: "usage.delta" as const, usage: dupA, model: "claude-opus-4-8" };
          yield { type: "usage.delta" as const, usage: dupB, model: "claude-opus-4-8" };
          yield { type: "usage.delta" as const, usage: dupB, model: "claude-opus-4-8" };
          yield {
            type: "session.completed" as const,
            model: "claude-opus-4-8",
            costUsd: 0.05,
            usage: { inputTokens: 102, outputTokens: 900, cacheCreationInputTokens: 600, cacheReadInputTokens: 600 },
          };
        }
        return { events: events(), interrupt: async () => undefined };
      },
    };
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: ac.signal,
      provider,
      watcherFactory: w.factory,
    });
    await drain(turn.events);
    const done = await turn.done;
    // Duplicates deduped (input 102, not 100×3 + 2×2); output rescued by the result (900, not 7).
    expect(done.usage).toMatchObject({
      inputTokens: 102,
      outputTokens: 900,
      cacheCreationInputTokens: 600,
      cacheReadInputTokens: 600,
    });
    // The result usage was authoritative (deltas did not exceed it) → trust the SDK
    // cost, do not reprice the inflated duplicated deltas.
    expect(done.usage?.costUsd).toBe(0.05);
  });

  test("final usage survives provider error events", async () => {
    const w = fakeWatcher();
    const ac = new AbortController();
    const provider = {
      id: "codex" as const,
      run() {
        async function* events() {
          yield {
            type: "session.error" as const,
            message: "codex interrupted after partial usage",
            recoverable: false,
            model: "gpt-5-codex",
            usage: { inputTokens: 20, outputTokens: 4, cacheReadInputTokens: 6 },
          };
        }
        return { events: events(), interrupt: async () => undefined };
      },
    } satisfies AgentProvider;

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: ac.signal,
      provider,
      watcherFactory: w.factory,
      model: "claude-opus-4-7",
    });

    const events = await drain(turn.events);
    expect(events.map((event) => event.message_type)).toEqual(["error"]);
    const done = await turn.done;
    expect(done.error?.message).toBe("codex interrupted after partial usage");
    expect(done.usage).toMatchObject({
      model: "gpt-5-codex",
      inputTokens: 20,
      outputTokens: 4,
      cacheReadInputTokens: 6,
    });
  });

  test("preserves partial output and reports an interrupted budget stop without a transcript error", async () => {
    const w = fakeWatcher();
    const capturedProviderOpts: ProviderRunOpts[] = [];
    const provider = fakeProvider("claude", (opts) => {
      capturedProviderOpts.push(opts);
      return normalizedEvents([
        {
          type: "session.started",
          provider: "claude",
          providerSessionId: "claude-budget-session",
          model: "claude-opus-4-8",
        },
        { type: "message", role: "assistant", text: "Partial but useful work." },
        {
          type: "file_write",
          path: "index.html",
          size: 120,
          mimeType: "text/html",
        },
        {
          type: "session.budget_exceeded",
          model: "claude-opus-4-8",
          costUsd: 3.75,
          usage: { inputTokens: 120, outputTokens: 30, cacheReadInputTokens: 40 },
        },
      ]);
    });

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: w.factory,
      maxBudgetUsd: 3.75,
    });

    const events = await drain(turn.events);
    expect(events.map((event) => event.message_type)).toEqual(["lifecycle", "message", "file_write"]);
    expect(events.some((event) => event.message_type === "error")).toBe(false);
    expect(capturedProviderOpts[0]?.maxBudgetUsd).toBe(3.75);
    expect(capturedProviderOpts[0]?.prompt).not.toContain("3.75");

    const done = await turn.done;
    expect(done.error).toBeNull();
    expect(done.budgetPaused).toBe(true);
    expect(done.settlement).toEqual({
      productOutcome: "not_settled",
      safetyGuardOutcome: "budget_paused",
      providerOperational: { observed: true, runStarted: true, failureKind: null },
    });
    expect(done.usage).toMatchObject({
      model: "claude-opus-4-8",
      inputTokens: 120,
      outputTokens: 30,
      cacheReadInputTokens: 40,
      costUsd: 3.75,
    });
  });

  test("non-fatal provider notices do not fail a subsequently completed turn", async () => {
    const w = fakeWatcher();
    const provider = fakeProvider("codex", () =>
      normalizedEvents([
        { type: "session.started", provider: "codex", providerSessionId: "thread-gpt-5-6" },
        {
          type: "provider.notice",
          provider: "codex",
          message: "Model metadata for `gpt-5.6-sol` not found. Defaulting to fallback metadata.",
          model: "gpt-5.6-sol",
        },
        { type: "message", role: "assistant", text: "I can help.", model: "gpt-5.6-sol" },
        {
          type: "session.completed",
          model: "gpt-5.6-sol",
          usage: { inputTokens: 18, outputTokens: 5, cacheReadInputTokens: 7 },
        },
      ]),
    );

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "Which model are you?",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: w.factory,
      model: "gpt-5.6-sol",
    });

    const emitted = await drain(turn.events);
    expect(emitted.map((event) => event.message_type)).toEqual(["lifecycle", "message"]);
    expect(emitted.map((event) => event.content)).toEqual([
      { type: "lifecycle", status: "running" },
      { type: "message", role: "assistant", text: "I can help.", model: "gpt-5.6-sol" },
    ]);
    const done = await turn.done;
    expect(done.error).toBeNull();
    expect(done.usage).toMatchObject({ model: "gpt-5.6-sol", inputTokens: 18, outputTokens: 5 });
  });

  test("a real session error after a provider notice still fails the turn", async () => {
    const w = fakeWatcher();
    const provider = fakeProvider("codex", () =>
      normalizedEvents([
        { type: "provider.notice", provider: "codex", message: "non-fatal warning", model: "gpt-5.6-sol" },
        { type: "session.error", message: "turn failed", recoverable: false, model: "gpt-5.6-sol" },
      ]),
    );

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: w.factory,
      model: "gpt-5.6-sol",
    });

    const emitted = await drain(turn.events);
    expect(emitted.map((event) => event.message_type)).toEqual(["error"]);
    const done = await turn.done;
    expect(done.error?.message).toBe("turn failed");
    expect(done.settlement).toEqual({
      productOutcome: "failed",
      safetyGuardOutcome: "clear",
      providerOperational: { observed: true, runStarted: true, failureKind: null },
    });
  });

  test("uses only Claude's final terminal error when the provider emits two", async () => {
    const provider = fakeProvider("claude", () =>
      normalizedEvents([
        {
          type: "session.error",
          message: "earlier assistant error",
          recoverable: true,
          providerOrigin: true,
          model: "claude-sonnet-4-6",
        },
        {
          type: "session.error",
          message: "authoritative final result error",
          recoverable: false,
          providerOrigin: true,
          model: "claude-sonnet-4-6",
        },
      ]),
    );
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: fakeWatcher().factory,
      model: "claude-sonnet-4-6",
    });

    const emitted = await drain(turn.events);
    const errors = emitted.filter((event) => event.message_type === "error");
    const done = await turn.done;

    expect(errors).toHaveLength(1);
    expect(errors[0]?.content).toEqual({
      type: "error",
      message: "authoritative final result error",
      recoverable: false,
      provider: "claude",
    });
    expect(done.error?.message).toBe("authoritative final result error");
  });

  test("personal auth failures retain a named code while raw diagnostics stay out of events", async () => {
    const w = fakeWatcher();
    const marker = "synthetic-secret-marker";
    const provider = fakeProvider("codex", () =>
      normalizedEvents([
        {
          type: "session.error",
          message: `401 invalid_grant ${marker}`,
          recoverable: false,
          model: "gpt-5.6-sol",
        },
      ]),
    );
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: w.factory,
      model: "gpt-5.6-sol",
      providerAuth: {
        source: "user_subscription",
        provider: "codex",
        providerEnv: { CODEX_HOME: "/private" },
        redactionValues: [marker],
      },
    });

    const emitted = await drain(turn.events);
    expect(JSON.stringify(emitted)).not.toContain(marker);
    expect(emitted.at(-1)?.content).toMatchObject({
      type: "error",
      message: "401 invalid_grant [redacted]",
      recoverable: false,
    });
    expect((await turn.done).error).toMatchObject({ code: "auth_expired" });
  });

  test.each([
    ["Claude", "claude", "claude-sonnet-4-6", { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-private-token" }],
    ["Codex", "codex", "gpt-6.1-terra", { CODEX_HOME: "/private" }],
  ] as const)("keeps a classified personal %s limit for typed settlement", async (_name, providerId, model, providerEnv) => {
    const marker = `synthetic-private-${providerId}-quota-marker`;
    const provider: AgentProvider = {
      id: providerId,
      run() {
        async function* events(): AsyncIterable<NormalizedEvent> {
          yield {
            type: "session.error",
            message: `429 quota exhausted ${marker}`,
            recoverable: false,
            providerOrigin: true,
            model,
          };
          throw new Error("Personal provider turn failed.");
        }
        return { events: events(), interrupt: async () => undefined };
      },
    };
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: fakeWatcher().factory,
      model,
      providerAuth: {
        source: "user_subscription",
        provider: providerId,
        providerEnv,
        redactionValues: [marker],
      },
    });

    const emitted = await drain(turn.events);
    const done = await turn.done;

    expect(done.error).toMatchObject({ code: "provider_limit" });
    expect(emitted.filter((event) => event.message_type === "error")).toHaveLength(1);
    expect(JSON.stringify({ emitted, error: done.error })).not.toContain(marker);
  });

  test.each([
    ["Claude", "claude", "claude-sonnet-4-6", { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-private-token" }],
    ["Codex", "codex", "gpt-6.1-terra", { CODEX_HOME: "/private" }],
  ] as const)("settles a terminal personal %s limit without a copy-coupled transcript mirror", async (_name, providerId, model, providerEnv) => {
    const marker = `synthetic-terminal-${providerId}-quota-marker`;
    const provider = fakeProvider(providerId, () =>
      normalizedEvents([
        {
          type: "session.error",
          message: `429 quota exhausted ${marker}`,
          recoverable: false,
          providerOrigin: true,
          model,
        },
      ]),
    );
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: fakeWatcher().factory,
      model,
      providerAuth: {
        source: "user_subscription",
        provider: providerId,
        providerEnv,
        redactionValues: [marker],
      },
    });

    const emitted = await drain(turn.events);
    const done = await turn.done;

    expect(done.error).toMatchObject({ code: "provider_limit" });
    expect(emitted.filter((event) => event.message_type === "error")).toEqual([
      expect.objectContaining({
        content: {
          type: "error",
          message: "429 quota exhausted [redacted]",
          recoverable: false,
          provider: providerId,
        },
      }),
    ]);
    expect(JSON.stringify({ emitted, error: done.error })).not.toContain(marker);
  });

  test("kills the provider before completing when personal output sanitization fails", async () => {
    const order: string[] = [];
    const provider: AgentProvider = {
      id: "codex",
      run() {
        async function* events(): AsyncIterable<NormalizedEvent> {
          yield { type: "message", role: "assistant", text: "provider output" };
        }
        return {
          events: events(),
          async interrupt() {
            order.push("interrupt:start");
            await Bun.sleep(1);
            order.push("interrupt:end");
          },
        };
      },
    };
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: fakeWatcher().factory,
      providerAuth: {
        source: "user_subscription",
        provider: "codex",
        providerEnv: { CODEX_HOME: "/private" },
        redactionValues: ["synthetic-secret-marker"],
        refreshRedactionValues: async () => {
          throw new Error("refresh read failed");
        },
      },
    });

    await drain(turn.events);
    const done = await turn.done;
    order.push("done");
    expect(done.error?.message).toBe("Personal provider turn failed.");
    expect(order).toEqual(["interrupt:start", "interrupt:end", "done"]);
  });

  test("logs the emitting provider and child occurrence for provider notices", async () => {
    const w = fakeWatcher();
    const provider = fakeProvider("claude", () =>
      normalizedEvents([
        {
          type: "provider.notice",
          provider: "codex",
          message: "child warning",
          model: "gpt-5.6-sol",
          subagentId: "occ-codex",
        },
        { type: "session.completed", model: "claude-opus-4-8" },
      ]),
    );
    const stderrLines: string[] = [];
    const originalStderrWrite = process.stderr.write;
    process.stderr.write = ((chunk: string) => {
      stderrLines.push(chunk.trim());
      return true;
    }) as typeof process.stderr.write;

    try {
      const turn = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: null,
        cwd: taskCwd,
        prompt: "p",
        abortSignal: new AbortController().signal,
        provider,
        watcherFactory: w.factory,
        model: "claude-opus-4-8",
      });
      await drain(turn.events);
      await turn.done;
    } finally {
      process.stderr.write = originalStderrWrite;
    }

    const notice = stderrLines.map((line) => JSON.parse(line)).find((entry) => entry.msg === "provider notice");
    expect(notice).toMatchObject({ provider: "codex", model: "gpt-5.6-sol", subagent_id: "occ-codex" });
  });

  test("wraps the user prompt with general root-agent workspace instructions", async () => {
    const w = fakeWatcher();
    const q = fakeQuery([initMsg(), resultSuccess()]);
    const ac = new AbortController();

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "Build a Subaru site",
      abortSignal: ac.signal,
      queryFn: q.queryFn,
      watcherFactory: w.factory,
      model: "claude-sonnet-5",
    });

    await drain(turn.events);
    await turn.done;

    expect(q.prompts[0]).toContain(`WORKSPACE ROOT: ${taskCwd}`);
    expect(q.prompts[0]).toContain("You are the client's product team in one seat at Awesomic");
    expect(q.prompts[0]).toContain("running as Claude on claude-sonnet-5;");
    // Host Claude provider (default when no sandbox is present): the SDK loads
    // skills via `skills: "all"`, so no CLI skill-path block is needed.
    expect(q.prompts[0]).not.toContain("Skill handbooks");
    expect(q.prompts[0]).toContain("design.md");
    expect(q.prompts[0]).toContain("references/");
    expect(q.prompts[0]).toContain("imports/");
    // Provider-native agent/skill metadata is the single advertising channel.
    expect(q.prompts[0]).not.toContain("Specialized subagents available via the Task tool");
    expect(q.prompts[0]).not.toContain("Automatic skill routing:");
    expect(q.prompts[0]).toContain("When you produce multiple previewable outputs, write `somic-artifacts.json`");
    expect(q.prompts[0]).not.toContain("Presentation deck requests:");
    expect(q.prompts[0]).toContain("Build a Subaru site");
  });

  test("a sandbox turn in a git project tells the agent to use its own worktree", async () => {
    // Vercel turns run in a sandbox cwd with no .git; the git fact comes from the worker's project tree.
    const hostWorkspaceRoot = await mkdtemp(join(tmpdir(), "loop-git-project-"));
    await mkdir(join(hostWorkspaceRoot, ".git"));
    try {
      const q = fakeQuery([initMsg(), resultSuccess()]);
      const turn = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: null,
        cwd: join(hostWorkspaceRoot, "sandbox-cwd-without-git"),
        hostWorkspaceRoot,
        prompt: "Commit my change",
        abortSignal: new AbortController().signal,
        queryFn: q.queryFn,
        watcherFactory: fakeWatcher().factory,
        model: "claude-sonnet-5",
      });
      await drain(turn.events);
      await turn.done;

      expect(q.prompts[0]).toContain(SHARED_GIT_WORKTREE_RULE);
    } finally {
      await rm(hostWorkspaceRoot, { recursive: true, force: true });
    }
  });

  test("a Drive turn takes the git fact the Drive reported, not the host cache", async () => {
    const hostWorkspaceRoot = await mkdtemp(join(tmpdir(), "loop-drive-git-"));
    try {
      const q = fakeQuery([initMsg(), resultSuccess()]);
      const turn = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: null,
        cwd: join(hostWorkspaceRoot, "drive-cwd"),
        hostWorkspaceRoot,
        workspaceHasGitRepository: true,
        prompt: "Commit my change",
        abortSignal: new AbortController().signal,
        queryFn: q.queryFn,
        watcherFactory: fakeWatcher().factory,
        model: "claude-sonnet-5",
      });
      await drain(turn.events);
      await turn.done;

      expect(q.prompts[0]).toContain(DRIVE_GIT_WORKTREE_RULE);
      expect(q.prompts[0]).not.toContain("not saved between turns");
    } finally {
      await rm(hostWorkspaceRoot, { recursive: true, force: true });
    }
  });

  test("sandboxed Claude prompt exposes CLI skill paths for Remotion video routing", async () => {
    const w = fakeWatcher();
    const ac = new AbortController();
    const prompts: string[] = [];
    const provider = fakeProvider("claude", (opts) => {
      prompts.push(opts.prompt);
      return normalizedEvents([
        { type: "session.started", provider: "claude", providerSessionId: "sdk-1", model: "claude-opus-4-8" },
        { type: "session.completed", model: "claude-opus-4-8" },
      ]);
    });

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "Create a branded launch video from our project assets using Video Studio",
      abortSignal: ac.signal,
      provider,
      watcherFactory: w.factory,
      sandbox: {} as never,
    });

    await drain(turn.events);
    await turn.done;

    const prompt = String(prompts[0]);
    expect(prompt).toContain("Skill handbooks");
    expect(prompt).toContain("./.claude/skills/remotion-video/SKILL.md");
    expect(prompt).not.toContain("Automatic skill routing:");
    expect(prompt).toContain("Video Studio");
  });

  describe("connected Agent Tools are announced only when the turn mounts them", () => {
    const GITHUB_TOOL = {
      slug: "github",
      runtimeServerKey: "tool_github",
      displayName: "GitHub",
      sourceScope: "project_available",
      runtimeMode: "direct_mcp",
      connectedLabel: null,
      personal: false,
    } as const;
    const GITHUB_MCP = {
      tool_github: { type: "http" as const, url: "https://api.githubcopilot.com/mcp/x/all/readonly" },
    };
    const GITHUB_READ_TOOL = "mcp__tool_github__get_file_contents";

    async function promptFor(
      providerId: AgentProvider["id"],
      opts: { sandboxed: boolean; token: string | null; resumed?: boolean; approved?: boolean },
    ): Promise<string> {
      const prompts: string[] = [];
      const provider = fakeProvider(providerId, (runOpts) => {
        prompts.push(runOpts.prompt);
        return normalizedEvents([
          { type: "session.started", provider: providerId, providerSessionId: "thread-1", model: "m" },
          { type: "session.completed", model: "m" },
        ]);
      });
      const turn = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: opts.resumed ? "thread-0" : null,
        cwd: taskCwd,
        prompt: "Open a draft PR in example-org/example-app",
        abortSignal: new AbortController().signal,
        provider,
        watcherFactory: fakeWatcher().factory,
        ...(opts.sandboxed ? { sandbox: {} as never } : {}),
        // Codex withholds an installed server whose tools the turn approved none of.
        allowedTools: opts.approved === false ? ["Read"] : ["Read", GITHUB_READ_TOOL],
        mcpServers: GITHUB_MCP,
        connectedAgentTools: [GITHUB_TOOL],
        mentionedApps: [{ installationId: "i-github", slug: "github", displayName: "GitHub" }],
        gitCredential: opts.token
          ? { token: opts.token, commitIdentity: { name: "Octo Cat", email: "octo@example.test" } }
          : null,
      });
      await drain(turn.events);
      await turn.done;
      return String(prompts[0]);
    }

    test("codex in a sandbox is pointed at $GH_TOKEN when it withholds the GitHub MCP", async () => {
      const prompt = await promptFor("codex", { sandboxed: true, token: "ghp_turn_token", approved: false });

      expect(prompt).toContain(
        "GitHub (`github`, available to this project): connected in Agent Tools, but its tools are not loaded in this chat.",
      );
      expect(prompt).toContain("`$GH_TOKEN`");
      expect(prompt).not.toContain("ghp_turn_token");
      expect(prompt).not.toContain("direct MCP tools are available");
      expect(prompt).not.toContain("Installed Agent Tools available this turn");
      expect(prompt).not.toContain(GITHUB_READ_TOOL);
    });

    test("a /-mentioned app is named only on a turn that mounts its server", async () => {
      const mention = 'The user explicitly asked to use "GitHub" on this turn: prefer its `mcp__tool_github__*` tools.';
      expect(await promptFor("claude", { sandboxed: true, token: null })).toContain(mention);
      expect(await promptFor("codex", { sandboxed: false, token: null })).toContain(mention);
      expect(await promptFor("codex", { sandboxed: true, token: null })).toContain(mention);
      expect(await promptFor("codex", { sandboxed: true, token: null, approved: false })).not.toContain(
        "mcp__tool_github__*",
      );
    });

    for (const providerId of [
      "claude",
      "codex",
      "opencode",
    ] as const) {
      test(`${providerId} in a sandbox announces the delivered GitHub MCP`, async () => {
        const prompt = await promptFor(providerId, { sandboxed: true, token: "ghp_turn_token" });

        expect(prompt).toContain(
          "GitHub (`github`, available to this project): connected; direct MCP tools are available",
        );
        expect(prompt).not.toContain("its tools are not loaded in this chat");
        expect(prompt).not.toContain("ghp_turn_token");
      });
    }

    test("without a GitHub credential the agent sends the person to Apps → GitHub", async () => {
      const prompt = await promptFor("codex", { sandboxed: true, token: null, approved: false });

      expect(prompt).toContain(
        "GitHub is not available here: tell the person to connect their own GitHub under Apps → GitHub.",
      );
      expect(prompt).not.toContain("$GH_TOKEN");
    });

    test("a resumed sandbox turn repeats the truth, since the last turn may have run elsewhere", async () => {
      const prompt = await promptFor("codex", {
        sandboxed: true,
        token: "ghp_turn_token",
        resumed: true,
        approved: false,
      });

      expect(prompt).toContain("its tools are not loaded in this chat");
      expect(prompt).not.toContain(GITHUB_READ_TOOL);
    });

    test("a host Claude turn that mounts the GitHub MCP still announces it", async () => {
      const prompt = await promptFor("claude", { sandboxed: false, token: "ghp_turn_token" });

      expect(prompt).toContain(
        "GitHub (`github`, available to this project): connected; direct MCP tools are available",
      );
      expect(prompt).toContain("Installed Agent Tools available this turn");
      expect(prompt).toContain(GITHUB_READ_TOOL);
    });

  });

  test("resumed provider prompt keeps dynamic turn context while skipping repeated static catalogs", async () => {
    const w = fakeWatcher();
    const q = fakeQuery([initMsg("sdk-existing"), resultSuccess("sdk-existing")]);
    const ac = new AbortController();
    const attachment: PromptAttachment = {
      type: "file",
      fileId: "file-1",
      name: "strategy.pdf",
      mimeType: "application/pdf",
      workspacePath: ".studio/refs/project-files/file-1-strategy.pdf",
    };
    const userPrompt = "Compare https://example.com and update the report";
    const allowedTools = ["Read", "mcp__tool_ordinal__ordinal_search_content"];
    const mcpServers = { tool_ordinal: { type: "http" as const, url: "https://ordinal.example.test/mcp" } };

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: "sdk-existing",
      cwd: taskCwd,
      prompt: userPrompt,
      promptAttachments: [attachment],
      abortSignal: ac.signal,
      queryFn: q.queryFn,
      watcherFactory: w.factory,
      allowedTools,
      mcpServers,
    });

    await drain(turn.events);
    await turn.done;

    const prompt = String(q.prompts[0]);
    const fullPrompt = buildWorkspacePrompt("claude", taskCwd, userPrompt, undefined, [attachment], {
      allowedTools,
      mcpServerKeys: Object.keys(mcpServers),
    });
    expect(prompt.length).toBeLessThan(fullPrompt.length * 0.85);
    expect(prompt).toContain(STUDIO_COMMUNICATION_PROMPT);
    expect(prompt).toContain("Reference URLs in this request");
    expect(prompt).not.toContain("mcp__browser__browse_url");
    expect(prompt).toContain("Use available read-only URL context as a fallback");
    expect(prompt).toContain("report the live URL as not verified");
    expect(prompt).toContain("User attachments for this turn");
    expect(prompt).toContain("strategy.pdf");
    expect(prompt).toContain("Installed Agent Tools available this turn");
    expect(prompt).toContain("mcp__tool_ordinal__ordinal_search_content");
    expect(prompt).toContain("<user_request>");
    expect(prompt).toContain(userPrompt);
    expect(prompt).not.toContain("WORKSPACE ROOT:");
    expect(prompt).not.toContain("TaskCreate");
    expect(prompt).not.toContain("workspace-seed.json");
    expect(prompt).not.toContain(".studio/refs/generated-artifacts/");
    expect(prompt).not.toContain("Specialized subagents available via the Task tool");
    expect(prompt).not.toContain("Project context files seeded in this workspace");
    expect(prompt).not.toContain("Presentation deck requests:");
  });

  test("Codex provider prompt includes Skill handbooks block with .codex/skills paths", async () => {
    const w = fakeWatcher();
    const capturedPrompts: string[] = [];
    const ac = new AbortController();

    // Fake Codex provider that captures the prompt passed to run()
    const claudeMod = await import("../providers/claude/adapter.ts");
    type LQFn = typeof claudeMod.ClaudeProvider extends new (fn: infer F) => unknown ? F : never;
    const queryFn = (({ prompt }: { prompt: string }) => {
      if (typeof prompt === "string") capturedPrompts.push(prompt);
      async function* empty() {
        yield {
          type: "result",
          subtype: "success",
          session_id: "s",
          total_cost_usd: 0,
        } as unknown as import("@anthropic-ai/claude-agent-sdk").SDKMessage;
      }
      return Object.assign(empty(), { interrupt: async () => undefined });
    }) as unknown as LQFn;
    const codexProvider = new claudeMod.ClaudeProvider(queryFn);
    // Override id to simulate Codex
    Object.defineProperty(codexProvider, "id", { get: () => "codex" });

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "What files are here?",
      abortSignal: ac.signal,
      provider: codexProvider,
      watcherFactory: w.factory,
    });

    await drain(turn.events);
    await turn.done;

    // First-turn Codex prompt advertises every skill handbook; resumed turns
    // use a compact prompt covered below.
    expect(capturedPrompts[0]).toContain("Skill handbooks");
    expect(capturedPrompts[0]).toContain(".codex/skills/artifact-planning/SKILL.md");
    expect(capturedPrompts[0]).toContain(".codex/skills/workspace-safety/SKILL.md");
    expect(capturedPrompts[0]).toContain(".codex/skills/code-project/SKILL.md");
    expect(capturedPrompts[0]).toContain(".codex/skills/data-analysis/SKILL.md");
    expect(capturedPrompts[0]).toContain(".codex/skills/report-writing/SKILL.md");
    expect(capturedPrompts[0]).toContain(".codex/skills/landing-page-craft/SKILL.md");
    expect(capturedPrompts[0]).toContain(".codex/skills/presentation-design/SKILL.md");

    // Both providers share common context
    expect(capturedPrompts[0]).toContain("design.md");
    expect(capturedPrompts[0]).toContain("references/");
    expect(capturedPrompts[0]).not.toContain("Specialized subagents available via the Task tool");
    expect(capturedPrompts[0]).not.toContain("Automatic skill routing:");
    expect(capturedPrompts[0]).not.toContain("Presentation deck requests:");
  });

  test("resumed Codex provider prompt does not repeat the full static root prompt", async () => {
    const w = fakeWatcher();
    const capturedPrompts: string[] = [];
    const ac = new AbortController();

    const claudeMod = await import("../providers/claude/adapter.ts");
    type LQFn = typeof claudeMod.ClaudeProvider extends new (fn: infer F) => unknown ? F : never;
    const queryFn = (({ prompt }: { prompt: string }) => {
      if (typeof prompt === "string") capturedPrompts.push(prompt);
      async function* empty() {
        yield {
          type: "result",
          subtype: "success",
          session_id: "thread-1",
          total_cost_usd: 0,
        } as unknown as import("@anthropic-ai/claude-agent-sdk").SDKMessage;
      }
      return Object.assign(empty(), { interrupt: async () => undefined });
    }) as unknown as LQFn;
    const codexProvider = new claudeMod.ClaudeProvider(queryFn);
    Object.defineProperty(codexProvider, "id", { get: () => "codex" });

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: "thread-1",
      cwd: taskCwd,
      prompt: "Make the chart clearer",
      abortSignal: ac.signal,
      provider: codexProvider,
      watcherFactory: w.factory,
    });

    await drain(turn.events);
    await turn.done;

    expect(capturedPrompts[0]).toContain(STUDIO_COMMUNICATION_PROMPT);
    expect(capturedPrompts[0]).toContain("Make the chart clearer");
    expect(capturedPrompts[0]).not.toContain("WORKSPACE ROOT:");
    expect(capturedPrompts[0]).not.toContain("Specialized subagents available via the Task tool");
    expect(capturedPrompts[0]).not.toContain("Presentation deck requests:");
    expect(capturedPrompts[0]).not.toContain("Skill handbooks");
  });

  test("Codex provider prompt narrows Skill handbooks to task-selected skills", async () => {
    const w = fakeWatcher();
    const capturedPrompts: string[] = [];
    const ac = new AbortController();

    const claudeMod = await import("../providers/claude/adapter.ts");
    type LQFn = typeof claudeMod.ClaudeProvider extends new (fn: infer F) => unknown ? F : never;
    const queryFn = (({ prompt }: { prompt: string }) => {
      if (typeof prompt === "string") capturedPrompts.push(prompt);
      async function* empty() {
        yield {
          type: "result",
          subtype: "success",
          session_id: "s",
          total_cost_usd: 0,
        } as unknown as import("@anthropic-ai/claude-agent-sdk").SDKMessage;
      }
      return Object.assign(empty(), { interrupt: async () => undefined });
    }) as unknown as LQFn;
    const codexProvider = new claudeMod.ClaudeProvider(queryFn);
    Object.defineProperty(codexProvider, "id", { get: () => "codex" });

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "Use the selected skill",
      abortSignal: ac.signal,
      provider: codexProvider,
      skills: ["artifact-planning", "workspace-safety", "image-prompting"],
      watcherFactory: w.factory,
    });

    await drain(turn.events);
    await turn.done;

    expect(capturedPrompts[0]).toContain(".codex/skills/artifact-planning/SKILL.md");
    expect(capturedPrompts[0]).toContain(".codex/skills/workspace-safety/SKILL.md");
    expect(capturedPrompts[0]).toContain(".codex/skills/image-prompting/SKILL.md");
    expect(capturedPrompts[0]).not.toContain(".codex/skills/code-project/SKILL.md");
  });

  test("Codex provider inlines exactly the selected skill handbooks, never a prompt-inferred one", async () => {
    const w = fakeWatcher();
    const capturedPrompts: string[] = [];
    const ac = new AbortController();
    const workspace = await mkdtemp(join(tmpdir(), "somic-codex-skills-"));

    try {
      for (const skill of ["artifact-planning", "workspace-safety", "humanizer"]) {
        const dir = join(workspace, ".codex", "skills", skill);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "SKILL.md"), `# ${skill}\n\nLoaded ${skill} handbook.`, "utf-8");
      }

      const claudeMod = await import("../providers/claude/adapter.ts");
      type LQFn = typeof claudeMod.ClaudeProvider extends new (fn: infer F) => unknown ? F : never;
      const queryFn = (({ prompt }: { prompt: string }) => {
        if (typeof prompt === "string") capturedPrompts.push(prompt);
        async function* empty() {
          yield {
            type: "result",
            subtype: "success",
            session_id: "s",
            total_cost_usd: 0,
          } as unknown as import("@anthropic-ai/claude-agent-sdk").SDKMessage;
        }
        return Object.assign(empty(), { interrupt: async () => undefined });
      }) as unknown as LQFn;
      const codexProvider = new claudeMod.ClaudeProvider(queryFn);
      Object.defineProperty(codexProvider, "id", { get: () => "codex" });

      const turn = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: null,
        cwd: workspace,
        prompt: "Humanize this copy so it sounds less AI-generated",
        abortSignal: ac.signal,
        provider: codexProvider,
        skills: ["artifact-planning", "workspace-safety"],
        watcherFactory: w.factory,
      });

      await drain(turn.events);
      await turn.done;

      expect(capturedPrompts[0]).toContain("Skill handbooks (already loaded");
      expect(capturedPrompts[0]).toContain("### artifact-planning");
      expect(capturedPrompts[0]).toContain("Loaded workspace-safety handbook.");
      expect(capturedPrompts[0]).not.toContain("### humanizer");
      expect(capturedPrompts[0]).not.toContain("Loaded humanizer handbook.");
      expect(capturedPrompts[0]).not.toContain("Automatic skill routing:");
      expect(capturedPrompts[0]).not.toContain("Read with the Read tool");
      expect(capturedPrompts[0]).not.toContain(".codex/skills/humanizer/SKILL.md");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("Codex provider includes selected manual skill handbooks", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "somic-codex-manual-skill-"));
    try {
      for (const skill of ["artifact-planning", "workspace-safety", "launch-qa-12345678"]) {
        const dir = join(workspace, ".codex", "skills", skill);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "SKILL.md"), `# ${skill}\n\nLoaded ${skill} handbook.`, "utf-8");
      }

      const prompt = await runCodexTurnCapturingPrompt({
        cwd: workspace,
        skills: ["artifact-planning", "workspace-safety", "launch-qa-12345678"],
        prompt: "Use my launch QA skill",
      });

      expect(prompt).toContain("### launch-qa-12345678");
      expect(prompt).toContain("Loaded launch-qa-12345678 handbook.");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("Codex resumed prompt keeps selected skills without prompt-inferred or full-catalog handbooks", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "somic-codex-resumed-skills-"));
    try {
      for (const skill of ["artifact-planning", "workspace-safety", "humanizer"]) {
        const dir = join(workspace, ".codex", "skills", skill);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "SKILL.md"), `# ${skill}\n\nLoaded ${skill} handbook.`, "utf-8");
      }

      const prompt = await runCodexTurnCapturingPrompt({
        cwd: workspace,
        skills: ["artifact-planning", "workspace-safety"],
        prompt: "Humanize this selected-skills copy",
        sdkSessionId: "codex-existing",
      });

      expect(prompt).toContain(STUDIO_COMMUNICATION_PROMPT);
      expect(prompt).toContain("### artifact-planning");
      expect(prompt).toContain("Loaded workspace-safety handbook.");
      expect(prompt).not.toContain("### humanizer");
      expect(prompt).not.toContain("Loaded humanizer handbook.");
      expect(prompt).not.toContain(".codex/skills/code-project/SKILL.md");
      expect(prompt).not.toContain("Specialized subagents available via the Task tool");
      expect(prompt).not.toContain("Presentation deck requests:");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  // Drives a Codex turn and returns the first prompt the provider saw.
  async function runCodexTurnCapturingPrompt(opts: {
    cwd: string;
    skills?: string[];
    prompt: string;
    sdkSessionId?: string | null;
  }): Promise<string> {
    const w = fakeWatcher();
    const capturedPrompts: string[] = [];
    const ac = new AbortController();
    const claudeMod = await import("../providers/claude/adapter.ts");
    type LQFn = typeof claudeMod.ClaudeProvider extends new (fn: infer F) => unknown ? F : never;
    const queryFn = (({ prompt }: { prompt: string }) => {
      if (typeof prompt === "string") capturedPrompts.push(prompt);
      async function* empty() {
        yield {
          type: "result",
          subtype: "success",
          session_id: "s",
          total_cost_usd: 0,
        } as unknown as import("@anthropic-ai/claude-agent-sdk").SDKMessage;
      }
      return Object.assign(empty(), { interrupt: async () => undefined });
    }) as unknown as LQFn;
    const codexProvider = new claudeMod.ClaudeProvider(queryFn);
    Object.defineProperty(codexProvider, "id", { get: () => "codex" });

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: opts.sdkSessionId ?? null,
      cwd: opts.cwd,
      prompt: opts.prompt,
      abortSignal: ac.signal,
      provider: codexProvider,
      skills: opts.skills,
      watcherFactory: w.factory,
    });
    await drain(turn.events);
    await turn.done;
    return capturedPrompts[0] ?? "";
  }

  test("Codex provider lists skill handbook paths instead of inlining when more than 4 are selected", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "somic-codex-skills-"));
    try {
      // Real handbook files exist, so the ONLY reason to fall back is the >4 count.
      const selected = ["artifact-planning", "workspace-safety", "code-project", "data-analysis", "report-writing"];
      for (const skill of selected) {
        const dir = join(workspace, ".codex", "skills", skill);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "SKILL.md"), `# ${skill}\n\nLoaded ${skill} handbook.`, "utf-8");
      }

      const prompt = await runCodexTurnCapturingPrompt({ cwd: workspace, skills: selected, prompt: "Use the skills" });

      expect(prompt).toContain("MUST read every listed handbook before answering or acting");
      expect(prompt).toContain(".codex/skills/report-writing/SKILL.md");
      expect(prompt).not.toContain("already loaded");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("Codex provider lists skill handbook paths instead of inlining when handbooks exceed the byte budget", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "somic-codex-skills-"));
    try {
      const selected = ["artifact-planning", "workspace-safety"];
      const oversized = "x".repeat(85 * 1024); // a single handbook over the 80KB inline budget
      for (const skill of selected) {
        const dir = join(workspace, ".codex", "skills", skill);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "SKILL.md"), `# ${skill}\n\n${oversized}`, "utf-8");
      }

      const prompt = await runCodexTurnCapturingPrompt({ cwd: workspace, skills: selected, prompt: "Use the skills" });

      expect(prompt).toContain("MUST read every listed handbook before answering or acting");
      expect(prompt).toContain(".codex/skills/artifact-planning/SKILL.md");
      expect(prompt).not.toContain("already loaded");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("queues committed reserved question events through the turn sequence while provider is paused", async () => {
    const registry = createAgentExternalEventRegistry();
    const w = fakeWatcher();
    let resumeProvider!: () => void;
    const provider: AgentProvider = {
      id: "claude",
      run(_opts: ProviderRunOpts): ProviderRunResult {
        return {
          events: (async function* () {
            yield { type: "session.started", provider: "claude", providerSessionId: "sdk-1" };
            await new Promise<void>((resolve) => {
              resumeProvider = resolve;
            });
            yield { type: "session.completed", model: "claude-opus-4-7" };
          })(),
          async interrupt() {},
        };
      },
    };
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "ask",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: w.factory,
      externalEventRegistry: registry,
    });

    const seen: AgentEventEnvelope[] = [];
    for await (const event of turn.events) {
      seen.push(event);
      if (event.seq === 1) {
        const reserved = registry.reserve(SESSION_ID, {
          role: "assistant",
          type: "agent_question",
          content: {
            type: "agent_question",
            questionId: "00000000-0000-4000-8000-000000000002",
            header: "Choice",
            question: "Pick?",
            options: [{ id: "a", label: "A", description: "A" }],
            multiSelect: false,
            allowFreeText: true,
            status: "pending",
          },
        });
        expect(reserved?.seq).toBe(2);
        expect(seen.map((item) => item.seq)).toEqual([1]);
        expect(registry.publishReserved(SESSION_ID, [reserved!])).toBe(true);
        resumeProvider();
      }
    }
    await turn.done;

    expect(seen.map((event) => event.message_type)).toEqual(["lifecycle", "agent_question"]);
    expect(seen.map((event) => event.seq)).toEqual([1, 2]);
  });

  test("surfaces an honest notice when the file organizer completes without executing any tool", async () => {
    const w = fakeWatcher();
    const q = fakeQuery([
      initMsg(),
      taskStarted("task-1", "file-organizer"),
      taskCompleted("task-1", 0),
      assistantText("Done! I organized 25 files into folders."),
      resultSuccess(),
    ]);
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "organize my files",
      abortSignal: new AbortController().signal,
      queryFn: q.queryFn,
      watcherFactory: w.factory,
    });

    const events = await drain(turn.events);
    await turn.done;

    const errors = events.filter((event) => event.message_type === "error");
    expect(errors).toHaveLength(1);
    const errorContent = errors[0]?.content as { message: string; recoverable: boolean };
    expect(errorContent.message).toContain("finished without changing anything");
    expect(errorContent.recoverable).toBe(true);
  });

  test("stays silent when the file organizer actually executed tools", async () => {
    const w = fakeWatcher();
    const q = fakeQuery([
      initMsg(),
      taskStarted("task-1", "file-organizer"),
      taskCompleted("task-1", 4),
      resultSuccess(),
    ]);
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "organize my files",
      abortSignal: new AbortController().signal,
      queryFn: q.queryFn,
      watcherFactory: w.factory,
    });

    const events = await drain(turn.events);
    await turn.done;

    expect(events.filter((event) => event.message_type === "error")).toHaveLength(0);
  });

  test("does not flag a non-organizer subagent that runs no tools", async () => {
    const w = fakeWatcher();
    const q = fakeQuery([initMsg(), taskStarted("task-1", "researcher"), taskCompleted("task-1", 0), resultSuccess()]);
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "research something",
      abortSignal: new AbortController().signal,
      queryFn: q.queryFn,
      watcherFactory: w.factory,
    });

    const events = await drain(turn.events);
    await turn.done;

    expect(events.filter((event) => event.message_type === "error")).toHaveLength(0);
  });
});

describe("subagent failure cause reaches the envelope the UI reads", () => {
  // The end-to-end chain the earlier round missed: a REAL Claude SDK
  // task_notification goes through the real event mapper, through the live v2
  // `loop.ts` consumer, and out as the `sub_agent` envelope the chat renders.
  // The previous proof only exercised the mapper and the dead v1 path, so
  // `loop.ts` silently dropped the cause and the render branch was dead code.
  async function subAgentEnvelope(notification: Record<string, unknown>) {
    // One process: its init, then the task it starts and ends.
    const state = createClaudeEventMapState();
    mapClaudeMessage({ type: "system", subtype: "init", session_id: "cause-chain", uuid: "u" } as never, state);
    const provider = fakeProvider("claude", () =>
      normalizedEvents([
        { type: "session.started", provider: "claude", providerSessionId: "cause-chain" },
        ...mapClaudeMessage(
          {
            type: "system",
            subtype: "task_started",
            task_id: "task-cause",
            description: "Fix the hero section",
            session_id: "cause-chain",
            uuid: "u",
          } as never,
          state,
        ),
        ...mapClaudeMessage(notification as never, state),
        { type: "session.completed" },
      ]),
    );
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      cwd: taskCwd,
      prompt: "hello",
      abortSignal: new AbortController().signal,
      watcherFactory: fakeWatcher().factory,
    });
    const events = await drain(turn.events);
    await turn.done;
    return events.find(
      (event) => event.content?.type === "sub_agent" && (event.content as { kind?: string }).kind === "errored",
    );
  }

  test("the provider's summary arrives as failureCause on the live v2 path", async () => {
    const envelope = await subAgentEnvelope({
      type: "system",
      subtype: "task_notification",
      task_id: "task-cause",
      status: "failed",
      output_file: "out",
      summary: "Edit tool failed: string to replace not found in styles.css",
      session_id: "cause-chain",
      uuid: "u",
    });
    expect(envelope).toBeDefined();
    expect(envelope?.content).toMatchObject({
      type: "sub_agent",
      kind: "errored",
      subagentId: "task-cause",
      failureCause: "Edit tool failed: string to replace not found in styles.css",
    });
  });

  test("an Agent Fusion child's own error arrives as failureCause, whatever provider ran it", async () => {
    // The second `subagent.errored` producer: `agent-call/runner.ts` reports a
    // failed @codex/@claude proposer with its `session.error` text. The loop
    // envelope is the shared boundary, so the same spread carries it.
    const root = fakeQuery([initMsg("root-session"), assistantText("final answer"), resultSuccess("root-session")]);
    const registry = fakeProviderRegistry({
      codex: fakeProvider("codex", () =>
        normalizedEvents([
          { type: "session.started", provider: "codex", providerSessionId: "c1", model: "gpt-5-codex" },
          { type: "session.error", message: "child crashed mid-edit", recoverable: false },
        ]),
      ),
    });
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: taskCwd,
      prompt: "@codex fix the bug",
      abortSignal: new AbortController().signal,
      queryFn: root.queryFn,
      watcherFactory: fakeWatcher().factory,
      agentProviderRegistry: registry,
    });
    const events = await drain(turn.events);
    await turn.done;
    const errored = events.find(
      (event) => event.content?.type === "sub_agent" && (event.content as { kind?: string }).kind === "errored",
    );
    expect(errored?.content).toMatchObject({
      type: "sub_agent",
      kind: "errored",
      failureCause: "child crashed mid-edit",
    });
  });
});
