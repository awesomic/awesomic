import { afterEach, describe, expect, test } from "bun:test";
import { createCursorFusionWorkerHooks } from "@/queue/cursor-fusion-worker.ts";
import { AGENT_FILESYSTEM_POLICY_VERSION } from "@/runtime/agent-filesystem-policy.ts";
import { createAgentCallRunner } from "../../agent-call/runner.ts";
import type { RequestedAgentRoute } from "../../model-capabilities/requested-agent-route.ts";
import type { NormalizedEvent } from "../../providers/normalized-event.ts";
import type { AgentProvider, ProviderRunOpts } from "../../providers/provider.ts";
import {
  MAX_CONCURRENT_RUN_AGENT_CALLS,
  MAX_RUN_AGENT_ATTEMPTS_PER_TURN,
  MAX_RUN_AGENT_CALLS_PER_TURN,
  RUN_AGENT_CHILD_TIMEOUT_MS,
  RUN_AGENT_TOOL,
  RUN_AGENT_TOOL_DESCRIPTION,
} from "../contract.ts";
import { createRunAgentTurnRegistry } from "../cross-worker.ts";
import {
  buildRunAgentCallInput,
  createRunAgentTurnHandler,
  createRunAgentTurnUsage,
  RUN_AGENT_QUEUED_START_TEXT,
  RUN_AGENT_STARTED_TEXT,
  registerRunAgentTurnHost,
  runAgentQueuedWaitText,
  runAgentStartsLeft,
  sharedTreeSubAgentRefusal,
} from "../turn-host.ts";
import { runToAnswer } from "./run-to-answer.ts";

const TURN = "11111111-1111-4111-8111-111111111111";
const CODEX: RequestedAgentRoute = { provider: "codex", model: "gpt-6.1-sol", effort: "high" };
const PROJECT_ID = "44444444-4444-4444-8444-444444444444";
const SESSION_ID = "55555555-5555-4555-8555-555555555555";
const CHILD_ID = "66666666-6666-4666-8666-666666666666";
const PROJECT_ROOT = `/work/artifacts/projects/${PROJECT_ID}`;
const PARENT_CONTEXT = `/work/artifacts/.somic-chat-contexts/${PROJECT_ID}/chat-a`;
const CHILD_ROOT = `/work/artifacts/.somic-agent-children/${PROJECT_ID}/${SESSION_ID}/${CHILD_ID}`;
const PARENT_POLICY = {
  version: AGENT_FILESYSTEM_POLICY_VERSION,
  kind: "agent_project_and_context_v1" as const,
  projectRoot: PROJECT_ROOT,
  contextRoot: PARENT_CONTEXT,
  temporaryRoot: `/work/artifacts/.somic-agent-turns/${SESSION_ID}`,
  runtimeReadExecuteRoots: ["/bin", "/usr"],
  authReadRoots: [],
};

function fakeProvider(
  id: AgentProvider["id"],
  events: (opts: ProviderRunOpts) => AsyncIterable<NormalizedEvent>,
  runs: ProviderRunOpts[] = [],
): AgentProvider & { interrupts: number } {
  const provider = {
    id,
    interrupts: 0,
    run(opts: ProviderRunOpts) {
      runs.push(opts);
      return {
        events: events(opts),
        async interrupt() {
          provider.interrupts += 1;
        },
      };
    },
  };
  return provider;
}

async function* emit(items: readonly NormalizedEvent[]): AsyncIterable<NormalizedEvent> {
  for (const item of items) yield item;
}

/** A child that runs until its abort signal fires. */
function waitingChild(id: AgentProvider["id"], started?: () => void) {
  return fakeProvider(id, (opts) =>
    (async function* () {
      started?.();
      await new Promise<void>((resolve) => opts.abortSignal.addEventListener("abort", () => resolve(), { once: true }));
      // Stopped before it finished: a stopped run reports no completion (adapters' contract).
      yield* [] as NormalizedEvent[];
    })(),
  );
}

function registry(providers: Partial<Record<AgentProvider["id"], AgentProvider>>) {
  return {
    select(id: AgentProvider["id"]) {
      const provider = providers[id];
      if (!provider) throw new Error(`missing provider ${id}`);
      return provider;
    },
  };
}

function handlerFor(runner: ReturnType<typeof createAgentCallRunner>, hostSignal = new AbortController().signal) {
  let next = 0;
  return createRunAgentTurnHandler({
    turnMessageId: TURN,
    runner,
    resolveRoute: async () => ({ ok: true, route: CODEX }),
    usage: createRunAgentTurnUsage(),
    hostSignal,
    createOccurrenceId: () => `child-${++next}`,
  });
}

describe("runAgentStartsLeft", () => {
  test("the lower of the two per-turn caps' remainders, never below zero", () => {
    expect(runAgentStartsLeft(createRunAgentTurnUsage())).toBe(MAX_RUN_AGENT_CALLS_PER_TURN);
    expect(runAgentStartsLeft({ started: 7, active: 1, attempts: 7 })).toBe(1);
    expect(runAgentStartsLeft({ started: MAX_RUN_AGENT_CALLS_PER_TURN, active: 0, attempts: 9 })).toBe(0);
    // Refused routes use attempts, not starts: near the attempt cap, the attempts bound it.
    expect(runAgentStartsLeft({ started: 2, active: 0, attempts: MAX_RUN_AGENT_ATTEMPTS_PER_TURN - 1 })).toBe(1);
    expect(runAgentStartsLeft({ started: 2, active: 0, attempts: MAX_RUN_AGENT_ATTEMPTS_PER_TURN + 1 })).toBe(0);
  });

  test("the tool description states the per-turn budget before the agent plans", () => {
    expect(RUN_AGENT_TOOL_DESCRIPTION).toContain(
      `one turn may start at most ${MAX_RUN_AGENT_CALLS_PER_TURN} sub-agents in total and run ${MAX_CONCURRENT_RUN_AGENT_CALLS} at once`,
    );
    expect(RUN_AGENT_TOOL_DESCRIPTION).toContain("starts_left");
  });
});

describe("buildRunAgentCallInput", () => {
  test("default: the parent's own folder, writable, exactly the named provider, a unique billing key", () => {
    expect(
      buildRunAgentCallInput({
        request: { prompt: "fix it", isolated: false },
        route: CODEX,
        turnMessageId: TURN,
        occurrenceId: "child-1",
      }),
    ).toEqual({
      occurrenceId: "child-1",
      billingOccurrenceKey: `run_agent:${TURN}:child-1`,
      provider: "codex",
      model: "gpt-6.1-sol",
      reasoningEffort: "high",
      prompt: "fix it",
      mode: "workspace_write",
      isolateWorkspace: false,
      exactProvider: true,
      depth: 1,
      timeoutMs: RUN_AGENT_CHILD_TIMEOUT_MS,
    });
  });

  test("isolated: Fusion's read-only throwaway copy", () => {
    const input = buildRunAgentCallInput({
      request: { prompt: "look", isolated: true },
      route: { ...CODEX, effort: null },
      turnMessageId: TURN,
      occurrenceId: "child-2",
    });
    expect(input).toMatchObject({ mode: "read_only", isolateWorkspace: true });
    expect(input).not.toHaveProperty("reasoningEffort");
  });
});

describe("run_agent turn handler", () => {
  test("a shared-folder child works in the parent's tree with its own context, no Studio tool credential, and no run_agent", async () => {
    const runs: ProviderRunOpts[] = [];
    const sharedWrites: string[] = [];
    const child = fakeProvider(
      "codex",
      () =>
        emit([
          { type: "file_write", path: "site/index.html", size: 10, mimeType: "text/html", deletedAt: null },
          {
            type: "file_write",
            path: "old.html",
            size: 0,
            mimeType: "text/html",
            deletedAt: "2026-10-24T00:00:00.000Z",
          },
          { type: "tool_use", toolName: "Write", toolUseId: "w1", input: { file_path: "notes.md", content: "x" } },
          { type: "tool_result", toolUseId: "w1", output: "ok", isError: false },
          { type: "message", role: "assistant", text: "Fixed the header." },
          { type: "session.completed", model: "gpt-6.1-sol" },
        ]),
      runs,
    );
    const roots: string[] = [];
    const runner = createAgentCallRunner({
      cwd: PROJECT_ROOT,
      chatContextRoot: PARENT_CONTEXT,
      registry: registry({ codex: child }),
      filesystemPolicy: PARENT_POLICY,
      sandboxProxyTokens: { llmOpenai: "openai-token", studioTools: "studio-tools-token" } as never,
      createChildId: () => CHILD_ID,
      sharedTreeChildOwnership: () => ({ childUid: 4242, parentUid: 1000, projectGid: 2000 }),
      prepareSharedTreeChildRoots: async ({ filesystemPolicy, ownership }) => {
        roots.push(`prepare:${filesystemPolicy.contextRoot}:${ownership?.childUid}`);
        return {
          chatContextRoot: filesystemPolicy.contextRoot,
          // A shell write (`printf > notes/from-shell.md`) no write tool reports.
          changedFiles: async () => ["notes/from-shell.md", "site/index.html"],
          handBack: async (paths) => {
            roots.push(`hand-back:${paths.join(",")}`);
            return [...paths];
          },
          cleanup: async () => {
            roots.push("cleanup");
          },
        };
      },
      onSharedWorkspaceWrite: (path) => sharedWrites.push(path),
    });
    const outcome = await runToAnswer(
      handlerFor(runner),
      { prompt: "fix the header", isolated: false },
      new AbortController().signal,
    );

    expect(outcome).toEqual({
      ok: true,
      result: {
        status: "completed",
        agent_id: "child-1",
        text: "Fixed the header.",
        provider: "codex",
        model: "gpt-6.1-sol",
        // The shell write appears beside the tool-reported ones, without duplicates.
        files_changed: ["site/index.html", "old.html", "notes.md", "notes/from-shell.md"],
        starts_left: 7,
      },
    });
    const opts = runs[0] as ProviderRunOpts;
    expect(opts.cwd).toBe(PROJECT_ROOT);
    // Its own context and temp, never the parent's chat context (provider state, MCP config, tool tokens).
    expect(opts.filesystemPolicy).toEqual({
      ...PARENT_POLICY,
      contextRoot: `${CHILD_ROOT}/context`,
      temporaryRoot: `${CHILD_ROOT}/temporary`,
    });
    expect(opts.chatContextRoot).toBe(`${CHILD_ROOT}/context`);
    // Files the child created go back to the parent chat after the scan, before its roots are removed.
    expect(roots).toEqual([
      `prepare:${CHILD_ROOT}/context:4242`,
      "hand-back:notes/from-shell.md,site/index.html",
      "cleanup",
    ]);
    // Depth 1 by what it holds: no Studio tools credential, so the broker refuses it.
    expect(opts.sandboxProxyTokens).toEqual({ llmOpenai: "openai-token" } as never);
    expect(opts.permissionMode).toBe("acceptEdits");
    expect(opts.sandboxMode).toBe("workspace-write");
    expect(opts.model).toBe("gpt-6.1-sol");
    expect(opts.reasoningEffort).toBe("high");
    // Depth 1: a child gets no MCP servers, so it can never call run_agent.
    expect(opts.mcpServers).toBeUndefined();
    expect(opts.allowedTools).not.toContain(RUN_AGENT_TOOL);
    // Its writes (shell writes included) reach the parent's manifest; its deletions never do.
    expect(sharedWrites).toEqual(["site/index.html", "notes/from-shell.md", "site/index.html"]);
  });

  test("an isolated child works in a throwaway copy and its writes never reach the parent", async () => {
    const runs: ProviderRunOpts[] = [];
    const sharedWrites: string[] = [];
    let cleaned = false;
    const child = fakeProvider(
      "codex",
      () =>
        emit([
          { type: "file_write", path: "scratch.html", size: 1, mimeType: "text/html", deletedAt: null },
          { type: "session.completed" },
        ]),
      runs,
    );
    const runner = createAgentCallRunner({
      cwd: "/work/project",
      registry: registry({ codex: child }),
      onSharedWorkspaceWrite: (path) => sharedWrites.push(path),
      prepareChildWorkspace: async () => ({
        cwd: "/tmp/isolated-copy",
        cleanup: async () => {
          cleaned = true;
        },
      }),
    });
    const outcome = await runToAnswer(
      handlerFor(runner),
      { prompt: "look", isolated: true },
      new AbortController().signal,
    );
    expect(outcome.ok && outcome.result.files_changed).toBeFalsy();
    expect(runs[0]?.cwd).toBe("/tmp/isolated-copy");
    expect(runs[0]?.permissionMode).toBe("plan");
    expect(runs[0]?.sandboxMode).toBe("read-only");
    expect(sharedWrites).toEqual([]);
    expect(cleaned).toBe(true);
  });

  test("the named provider runs: the route request is bound to it", async () => {
    const routeRequests: unknown[] = [];
    const runner = createAgentCallRunner({
      cwd: "/work/project",
      registry: registry({
        codex: fakeProvider("codex", () => emit([{ type: "session.completed" }])),
        cursor: fakeProvider("cursor", () => {
          throw new Error("a codex request must not run on cursor");
        }),
      }),
      resolveChildExecutionRoute: async (request) => {
        routeRequests.push(request);
        // A substituting policy that honors the binding, like the worker's Cursor-first hook.
        return request.exactProvider
          ? {
              requestedProvider: "codex",
              effectiveProvider: "codex",
              effectiveModel: request.requestedModel,
              reason: "explicit_binding",
            }
          : { requestedProvider: "codex", effectiveProvider: "cursor", reason: "cursor" };
      },
    });
    const outcome = await runToAnswer(
      handlerFor(runner),
      { prompt: "x", isolated: false },
      new AbortController().signal,
    );
    expect(outcome.ok && outcome.result.provider).toBe("codex");
    expect(routeRequests).toEqual([
      { requestedProvider: "codex", requestedModel: "gpt-6.1-sol", reasoningEffort: "high", exactProvider: true },
    ]);
  });

  test("a refused route never starts a child and does not use up the turn's calls", async () => {
    const runs: ProviderRunOpts[] = [];
    const runner = createAgentCallRunner({
      cwd: "/work",
      registry: registry({ codex: fakeProvider("codex", () => emit([{ type: "session.completed" }]), runs) }),
    });
    let allow = false;
    const handler = createRunAgentTurnHandler({
      turnMessageId: TURN,
      runner,
      resolveRoute: async () => (allow ? { ok: true, route: CODEX } : { ok: false, reason: "not allowed" }),
      usage: createRunAgentTurnUsage(),
      hostSignal: new AbortController().signal,
    });
    for (let index = 0; index < MAX_RUN_AGENT_CALLS_PER_TURN + 2; index++) {
      expect(await handler({ prompt: "x", isolated: false }, new AbortController().signal)).toEqual({
        ok: false,
        error: "not allowed",
      });
    }
    allow = true;
    expect((await runToAnswer(handler, { prompt: "x", isolated: false })).ok).toBe(true);
    expect(runs).toHaveLength(1);
  });

  test(`caps a turn at ${MAX_RUN_AGENT_CALLS_PER_TURN} calls in total, and every answer says how many starts are left`, async () => {
    const runner = createAgentCallRunner({
      cwd: "/work",
      registry: registry({ codex: fakeProvider("codex", () => emit([{ type: "session.completed" }])) }),
    });
    const handler = handlerFor(runner);
    // Prod 11-04: three-reviewer rounds met the cap on the 9th start, which the agent
    // learned only from the refusal. Every start and every wait now counts down.
    for (let index = 0; index < MAX_RUN_AGENT_CALLS_PER_TURN - 1; index++) {
      const left = MAX_RUN_AGENT_CALLS_PER_TURN - index - 1;
      const started = await handler({ prompt: `x${index}`, isolated: true }, new AbortController().signal);
      expect(started.ok && started.result).toMatchObject({ status: "running", starts_left: left });
      const answer = await runToAnswer(handler, { prompt: `x${index}`, isolated: true });
      expect(answer.ok && answer.result).toMatchObject({ agent_id: `child-${index + 1}`, starts_left: left });
    }
    const last = await handler({ prompt: "the last one", isolated: true }, new AbortController().signal);
    const lastId = last?.ok ? last.result.agent_id : undefined;
    expect(lastId).toBeString();
    expect(last.ok && last.result).toMatchObject({ status: "running", starts_left: 0 });
    const refused = await handler({ prompt: "one more", isolated: true }, new AbortController().signal);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error).toContain(`already started ${MAX_RUN_AGENT_CALLS_PER_TURN}`);
      expect(refused.error).toContain("You can still wait for the sub-agents already started");
    }
    // What the refusal promises: a wait on a sub-agent already started still answers.
    const waited = await handler({ agent_id: lastId ?? "" }, new AbortController().signal);
    expect(waited?.ok).toBe(true);
    if (waited?.ok) {
      expect(waited.result.agent_id).toBe(lastId);
      expect(waited.result.status).not.toBe("running");
    }
  });

  test(`caps a turn at ${MAX_CONCURRENT_RUN_AGENT_CALLS} running at once`, async () => {
    const turn = new AbortController();
    const runner = createAgentCallRunner({
      cwd: "/work",
      abortSignal: turn.signal,
      registry: registry({ codex: waitingChild("codex") }),
      prepareChildWorkspace: async () => ({ cwd: "/tmp/copy", cleanup: async () => undefined }),
    });
    const handler = handlerFor(runner, turn.signal);
    const running = Array.from({ length: MAX_CONCURRENT_RUN_AGENT_CALLS }, (_, index) =>
      handler({ prompt: `x${index}`, isolated: true }, new AbortController().signal),
    );
    await Bun.sleep(10);
    const refused = await handler({ prompt: "one more", isolated: true }, new AbortController().signal);
    expect(refused).toEqual({
      ok: false,
      error: `${MAX_CONCURRENT_RUN_AGENT_CALLS} sub-agents are already running in this turn. Wait for one to finish.`,
    });
    turn.abort();
    await Promise.all(running);
  });

  test("Stop on the parent turn interrupts a running child", async () => {
    const turn = new AbortController();
    let started!: () => void;
    const childStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const child = waitingChild("codex", () => started());
    const runner = createAgentCallRunner({
      cwd: "/work",
      abortSignal: turn.signal,
      registry: registry({ codex: child }),
    });
    const pending = runToAnswer(handlerFor(runner, turn.signal), { prompt: "x", isolated: false });
    await childStarted;
    turn.abort();
    const outcome = await pending;
    expect(outcome.ok && outcome.result.status).toBe("interrupted");
    expect(child.interrupts).toBeGreaterThan(0);
    // A stopped turn starts no more children.
    expect(
      await handlerFor(runner, turn.signal)({ prompt: "x", isolated: false }, new AbortController().signal),
    ).toEqual({ ok: false, error: "The calling turn has stopped." });
  });

  test("a dropped wait loses nothing: the child keeps running, runs once, and a new wait gets its answer", async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const runs: ProviderRunOpts[] = [];
    const billed: unknown[] = [];
    const child = fakeProvider(
      "codex",
      () =>
        (async function* () {
          await finished;
          yield { type: "message", role: "assistant", text: "The answer." } as NormalizedEvent;
          yield { type: "session.completed", usage: { inputTokens: 10, outputTokens: 2 } } as NormalizedEvent;
        })(),
      runs,
    );
    const runner = createAgentCallRunner({
      cwd: "/work",
      registry: registry({ codex: child }),
      onChildUsage: (usage) => billed.push(usage),
    });
    const handler = handlerFor(runner);
    const started = await handler({ prompt: "x", isolated: false }, new AbortController().signal);
    expect(started).toEqual({
      ok: true,
      result: {
        status: "running",
        agent_id: "child-1",
        text: RUN_AGENT_STARTED_TEXT,
        provider: "codex",
        model: "gpt-6.1-sol",
        starts_left: 7,
      },
    });
    // The wait's connection is lost: the caller gives up on it.
    const lost = new AbortController();
    const firstWait = handler({ agent_id: "child-1" }, lost.signal);
    lost.abort();
    expect(await firstWait).toEqual({
      ok: false,
      error: "The wait was cancelled. The sub-agent keeps working: wait again with the same agent_id.",
    });
    finish();
    const answer = await handler({ agent_id: "child-1" }, new AbortController().signal);
    expect(answer.ok && answer.result).toMatchObject({ status: "completed", agent_id: "child-1", text: "The answer." });
    // Asking again returns the kept answer; nothing runs or bills twice.
    expect(await handler({ agent_id: "child-1" }, new AbortController().signal)).toEqual(answer);
    expect(runs).toHaveLength(1);
    expect(billed).toHaveLength(1);
  });

  test("every result names the turn's other sub-agents and where each stands, so an answer the agent never waited for again is not lost", async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const runner = createAgentCallRunner({
      cwd: "/work",
      registry: registry({
        codex: fakeProvider("codex", (opts) =>
          (async function* () {
            if (opts.prompt.includes("held-review")) await finished;
            yield { type: "message", role: "assistant", text: "The answer." } as NormalizedEvent;
            yield { type: "session.completed" } as NormalizedEvent;
          })(),
        ),
      }),
      // Isolated copies, so the held child does not hold the shared folder's one writer slot.
      prepareChildWorkspace: async () => ({ cwd: "/tmp/copy", cleanup: async () => undefined }),
    });
    const handler = handlerFor(runner);
    const signal = () => new AbortController().signal;
    // Alone in the turn, a result lists no one else, itself included.
    const first = await handler({ prompt: "held-review", isolated: true }, signal());
    expect(first.ok && first.result.other_sub_agents).toBeUndefined();
    const second = await handler({ prompt: "quick-review", isolated: true }, signal());
    expect(second.ok && second.result.other_sub_agents).toEqual([{ agent_id: "child-1", status: "running" }]);
    expect((await handler({ agent_id: "child-2" }, signal())).ok).toBe(true);

    // child-1's wait dropped and the agent moved on; once it finishes, the next call says so.
    finish();
    // Settling takes a few runner steps; the kept wait on child-2 reads where child-1 stands meanwhile.
    let child1 = "running";
    for (let tries = 0; tries < 200 && child1 === "running"; tries++) {
      const waited = await handler({ agent_id: "child-2" }, signal());
      child1 = (waited.ok && waited.result.other_sub_agents?.[0]?.status) || "running";
      if (child1 === "running") await Bun.sleep(1);
    }
    expect(child1).toBe("completed");
    const third = await handler({ prompt: "another-review", isolated: true }, signal());
    expect(third.ok && third.result.other_sub_agents).toEqual([
      { agent_id: "child-1", status: "completed" },
      { agent_id: "child-2", status: "completed" },
    ]);
    const kept = await handler({ agent_id: "child-1" }, signal());
    expect(kept.ok && kept.result).toMatchObject({ status: "completed", agent_id: "child-1", text: "The answer." });
  });

  test("a start whose answer is lost does not start a second child: the same start again returns the same agent_id", async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let releaseRoute!: () => void;
    const routeHeld = new Promise<void>((resolve) => {
      releaseRoute = resolve;
    });
    const runs: ProviderRunOpts[] = [];
    const billed: unknown[] = [];
    const child = fakeProvider(
      "codex",
      () =>
        (async function* () {
          await finished;
          yield { type: "message", role: "assistant", text: "The answer." } as NormalizedEvent;
          yield { type: "session.completed", usage: { inputTokens: 10, outputTokens: 2 } } as NormalizedEvent;
        })(),
      runs,
    );
    const runner = createAgentCallRunner({
      cwd: "/work",
      registry: registry({ codex: child }),
      onChildUsage: (usage) => billed.push(usage),
    });
    let next = 0;
    const handler = createRunAgentTurnHandler({
      turnMessageId: TURN,
      runner,
      resolveRoute: async () => {
        await routeHeld;
        return { ok: true, route: CODEX };
      },
      usage: createRunAgentTurnUsage(),
      hostSignal: new AbortController().signal,
      createOccurrenceId: () => `child-${++next}`,
    });
    // The first start's answer never reaches the caller (the connection went quiet), so it starts again:
    // once while the first is still being admitted, and once after the first launched.
    const lostStart = handler({ prompt: "x", isolated: false }, new AbortController().signal);
    const retryWhileAdmitting = handler({ prompt: "x", isolated: false }, new AbortController().signal);
    releaseRoute();
    await lostStart;
    const retryAfterLaunch = await handler({ prompt: "x", isolated: false }, new AbortController().signal);
    for (const retry of [await retryWhileAdmitting, retryAfterLaunch]) {
      expect(retry).toEqual({
        ok: true,
        result: {
          status: "running",
          agent_id: "child-1",
          text: "Already started by the same call in this turn. Call run_agent with only this agent_id to wait for its answer.",
          provider: "codex",
          model: "gpt-6.1-sol",
          starts_left: 7,
        },
      });
    }
    finish();
    const answer = await handler({ agent_id: "child-1" }, new AbortController().signal);
    expect(answer.ok && answer.result).toMatchObject({ status: "completed", agent_id: "child-1", text: "The answer." });
    expect(runs).toHaveLength(1);
    expect(billed).toHaveLength(1);
    // A caller that waited on the child holds its id: the same start again is new work.
    const rerun = await runToAnswer(handler, { prompt: "x", isolated: false });
    expect(rerun.ok && rerun.result).toMatchObject({ status: "completed", agent_id: "child-2" });
    expect(runs).toHaveLength(2);
  });

  test("a refused start, or a failed child its caller waited on, leaves the same start free to run again", async () => {
    const runs: ProviderRunOpts[] = [];
    let fail = true;
    const runner = createAgentCallRunner({
      cwd: "/work",
      registry: registry({
        codex: fakeProvider(
          "codex",
          () =>
            emit(
              fail
                ? [{ type: "session.error", message: "provider down", recoverable: false }]
                : [{ type: "session.completed" }],
            ),
          runs,
        ),
      }),
    });
    let allow = false;
    let next = 0;
    const handler = createRunAgentTurnHandler({
      turnMessageId: TURN,
      runner,
      resolveRoute: async () => (allow ? { ok: true, route: CODEX } : { ok: false, reason: "not allowed" }),
      usage: createRunAgentTurnUsage(),
      hostSignal: new AbortController().signal,
      createOccurrenceId: () => `child-${++next}`,
    });
    expect(await handler({ prompt: "x", isolated: false }, new AbortController().signal)).toEqual({
      ok: false,
      error: "not allowed",
    });
    allow = true;
    const failed = await runToAnswer(handler, { prompt: "x", isolated: false });
    expect(failed.ok && failed.result).toMatchObject({ status: "failed", agent_id: "child-1" });
    fail = false;
    const retried = await runToAnswer(handler, { prompt: "x", isolated: false });
    expect(retried.ok && retried.result).toMatchObject({ status: "completed", agent_id: "child-2" });
    expect(runs).toHaveLength(2);
  });

  test("an agent_id belongs to its own turn: another turn's handler cannot read it", async () => {
    const runner = createAgentCallRunner({
      cwd: "/work",
      registry: registry({ codex: fakeProvider("codex", () => emit([{ type: "session.completed" }])) }),
    });
    const first = handlerFor(runner);
    const started = await first({ prompt: "x", isolated: false }, new AbortController().signal);
    const agentId = started.ok ? (started.result.agent_id ?? "") : "";
    expect(agentId).toBe("child-1");
    const other = await handlerFor(runner)({ agent_id: agentId }, new AbortController().signal);
    expect(other.ok).toBe(false);
  });

  test("a wait still open when the turn ends returns the stopped child's answer", async () => {
    const turn = new AbortController();
    let started!: () => void;
    const childStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const runner = createAgentCallRunner({
      cwd: "/work",
      registry: registry({ codex: waitingChild("codex", () => started()) }),
    });
    const handler = handlerFor(runner, turn.signal);
    await handler({ prompt: "x", isolated: false }, new AbortController().signal);
    await childStarted;
    const wait = handler({ agent_id: "child-1" }, new AbortController().signal);
    turn.abort();
    const outcome = await wait;
    expect(outcome.ok && outcome.result.status).toBe("interrupted");
  });

  test("a child whose runner throws reads failed to its wait and gives its slots back", async () => {
    const usage = createRunAgentTurnUsage();
    const handler = createRunAgentTurnHandler({
      turnMessageId: TURN,
      runner: {
        run: async () => {
          throw new Error("no sandbox");
        },
      },
      resolveRoute: async () => ({ ok: true, route: CODEX }),
      usage,
      hostSignal: new AbortController().signal,
      createOccurrenceId: () => "child-1",
    });
    expect(await runToAnswer(handler, { prompt: "x", isolated: false })).toEqual({
      ok: true,
      result: {
        status: "failed",
        agent_id: "child-1",
        text: "The sub-agent could not start: no sandbox",
        provider: "codex",
        model: "gpt-6.1-sol",
        starts_left: 7,
      },
    });
    expect(usage).toEqual({ started: 1, active: 0, attempts: 1 });
  });

  test("a wait returns running after its window and the answer on a later wait", async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const child = fakeProvider("codex", () =>
      (async function* () {
        await finished;
        yield { type: "session.completed" } as NormalizedEvent;
      })(),
    );
    const runner = createAgentCallRunner({ cwd: "/work", registry: registry({ codex: child }) });
    const handler = createRunAgentTurnHandler({
      turnMessageId: TURN,
      runner,
      resolveRoute: async () => ({ ok: true, route: CODEX }),
      usage: createRunAgentTurnUsage(),
      hostSignal: new AbortController().signal,
      createOccurrenceId: () => "child-1",
      waitMs: 10,
    });
    await handler({ prompt: "x", isolated: false }, new AbortController().signal);
    const early = await handler({ agent_id: "child-1" }, new AbortController().signal);
    expect(early.ok && early.result.status).toBe("running");
    finish();
    const late = await handler({ agent_id: "child-1" }, new AbortController().signal);
    expect(late.ok && late.result.status).toBe("completed");
    expect(await handler({ agent_id: "nobody" }, new AbortController().signal)).toEqual({
      ok: false,
      error:
        "No running or finished sub-agent has that agent_id in this turn: a sub-agent stops when the turn that started it ends (or a restart stops it). Start it again if you still need its work.",
    });
  });

  test("a writer queued behind another says it is queued and for how long, never 'Still working'", async () => {
    let releaseFirst!: () => void;
    const firstHolds = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const child = fakeProvider("codex", (opts) =>
      (async function* () {
        if (opts.prompt === "a") await firstHolds;
        yield { type: "session.completed" } as NormalizedEvent;
      })(),
    );
    const runner = createAgentCallRunner({ cwd: "/work", registry: registry({ codex: child }) });
    let clock = 1_000_000;
    let next = 0;
    const handler = createRunAgentTurnHandler({
      turnMessageId: TURN,
      runner,
      resolveRoute: async () => ({ ok: true, route: CODEX }),
      usage: createRunAgentTurnUsage(),
      hostSignal: new AbortController().signal,
      createOccurrenceId: () => `child-${++next}`,
      waitMs: 10,
      now: () => clock,
    });
    const first = await handler({ prompt: "a", isolated: false }, new AbortController().signal);
    expect(first.ok && first.result.text).toBe(RUN_AGENT_STARTED_TEXT);
    const second = await handler({ prompt: "b", isolated: false }, new AbortController().signal);
    expect(second.ok && second.result).toMatchObject({ status: "running", text: RUN_AGENT_QUEUED_START_TEXT });
    expect(RUN_AGENT_QUEUED_START_TEXT).toContain(
      "It starts when the folder is free, unless your turn ends first, or Studio's balance runs out for a Studio-funded sub-agent.",
    );

    clock += 12 * 60_000 + 5_000;
    const queued = await handler({ agent_id: "child-2" }, new AbortController().signal);
    expect(queued.ok && queued.result).toMatchObject({ status: "running", text: runAgentQueuedWaitText(725_000) });
    expect(queued.ok && queued.result.text).toStartWith("Queued for 12m 5s, not started yet:");
    // The one that holds the folder lists it as queued, with how long, not as plain running.
    clock += 1_000;
    // The writer that holds the folder really is working.
    const working = await handler({ agent_id: "child-1" }, new AbortController().signal);
    expect(working.ok && working.result.text).toBe("Still working. Wait again with the same agent_id.");
    expect(working.ok && working.result.other_sub_agents).toEqual([
      { agent_id: "child-2", status: "running", queued_for_seconds: 726 },
    ]);
    // A dropped wait on the queued one says it is still queued, not that it keeps working.
    const dropped = new AbortController();
    dropped.abort();
    expect(await handler({ agent_id: "child-2" }, dropped.signal)).toEqual({
      ok: false,
      error:
        "The wait was cancelled. The sub-agent is still queued and has not started: wait again with the same agent_id.",
    });

    releaseFirst();
    const answer = await handler({ agent_id: "child-2" }, new AbortController().signal);
    expect(answer.ok && answer.result.status).toBe("completed");
  });

  test("a queued sibling the balance stopped is listed as stopped, never as still queued", async () => {
    // Every child here is Studio-funded: the balance running out stops the running one and the queued one.
    const child = fakeProvider("codex", (opts) =>
      (async function* () {
        await new Promise<void>((resolve) =>
          opts.abortSignal.addEventListener("abort", () => resolve(), { once: true }),
        );
        yield* [] as NormalizedEvent[];
      })(),
    );
    const runner = createAgentCallRunner({ cwd: "/work", registry: registry({ codex: child }) });
    const balance = new AbortController();
    let clock = 1_000_000;
    let next = 0;
    const handler = createRunAgentTurnHandler({
      turnMessageId: TURN,
      runner,
      resolveRoute: async () => ({ ok: true, route: CODEX }),
      usage: createRunAgentTurnUsage(),
      hostSignal: new AbortController().signal,
      balanceExhausted: balance.signal,
      createOccurrenceId: () => `child-${++next}`,
      waitMs: 10,
      now: () => clock,
    });
    await handler({ prompt: "a", isolated: false }, new AbortController().signal);
    const queued = await handler({ prompt: "b", isolated: false }, new AbortController().signal);
    expect(queued.ok && queued.result.text).toBe(RUN_AGENT_QUEUED_START_TEXT);

    balance.abort();
    const stopped = await handler({ agent_id: "child-2" }, new AbortController().signal);
    expect(stopped.ok && stopped.result.status).toBe("interrupted");
    clock += 60_000;
    const first = await handler({ agent_id: "child-1" }, new AbortController().signal);
    expect(first.ok && first.result.status).toBe("interrupted");
    expect(first.ok && first.result.other_sub_agents).toEqual([{ agent_id: "child-2", status: "interrupted" }]);
  });

  function admissionHandler(
    admitChild: () => Promise<{ ok: true; maxBudgetUsd?: number } | { ok: false; reason: string }>,
    runs: ProviderRunOpts[],
    hostSignal = new AbortController().signal,
  ) {
    const usage = createRunAgentTurnUsage();
    const runner = createAgentCallRunner({
      cwd: "/work",
      registry: registry({ codex: fakeProvider("codex", () => emit([{ type: "session.completed" }]), runs) }),
    });
    const handler = createRunAgentTurnHandler({
      turnMessageId: TURN,
      runner,
      resolveRoute: async () => ({ ok: true, route: CODEX }),
      admitChild,
      usage,
      hostSignal,
      admissionTimeoutMs: 20,
    });
    return { handler, usage };
  }

  test("a hung billing check is refused and does not block later admissions", async () => {
    const runs: ProviderRunOpts[] = [];
    let calls = 0;
    const { handler, usage } = admissionHandler(async () => {
      calls += 1;
      if (calls === 1) return new Promise(() => undefined);
      return { ok: true };
    }, runs);
    const first = handler({ prompt: "x", isolated: false }, new AbortController().signal);
    const second = handler({ prompt: "y", isolated: false }, new AbortController().signal);
    expect(await first).toEqual({ ok: false, error: "The billing check timed out. Try again." });
    expect((await second).ok).toBe(true);
    expect(runs).toHaveLength(1);
    expect(usage.active).toBe(0);
  });

  test("a call stopped while its balance check is pending returns stopped and never runs", async () => {
    const runs: ProviderRunOpts[] = [];
    let release: (() => void) | undefined;
    const { handler, usage } = admissionHandler(async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return { ok: true, maxBudgetUsd: 1 };
    }, runs);
    const pending = new AbortController();
    const call = handler({ prompt: "x", isolated: false }, pending.signal);
    await new Promise((resolve) => setTimeout(resolve, 5));
    pending.abort();
    expect(await call).toEqual({ ok: false, error: "The calling turn has stopped." });
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(runs).toHaveLength(0);
    expect(usage.started).toBe(0);
    expect(usage.active).toBe(0);
  });

  test("the turn's Stop cancels every launch still waiting to start", async () => {
    const runs: ProviderRunOpts[] = [];
    const host = new AbortController();
    const { handler, usage } = admissionHandler(() => new Promise(() => undefined), runs, host.signal);
    const waiting = [1, 2, 3].map(() => handler({ prompt: "x", isolated: false }, new AbortController().signal));
    await new Promise((resolve) => setTimeout(resolve, 2));
    host.abort();
    for (const outcome of await Promise.all(waiting)) {
      expect(outcome).toEqual({ ok: false, error: "The calling turn has stopped." });
    }
    expect(runs).toHaveLength(0);
    expect(usage.started).toBe(0);
    expect(usage.active).toBe(0);
  });

  test("a call aborted right after admission spawns nothing", async () => {
    const runs: ProviderRunOpts[] = [];
    const call = new AbortController();
    const { handler, usage } = admissionHandler(async () => {
      call.abort();
      return { ok: true, maxBudgetUsd: 2 };
    }, runs);
    expect(await handler({ prompt: "x", isolated: false }, call.signal)).toEqual({
      ok: false,
      error: "The calling turn has stopped.",
    });
    expect(runs).toHaveLength(0);
    expect(usage.active).toBe(0);
    expect(usage.started).toBe(0);
  });
});

describe("sharedTreeSubAgentRefusal", () => {
  const project = "agent_project_and_context_v1" as const;

  test("a DigitalOcean runner older than the shared-tree policy is refused with the isolated alternative", () => {
    for (const runnerVersion of ["runner-daemon-v12", null, undefined, "garbage"]) {
      const reason = sharedTreeSubAgentRefusal({
        runtimeBackendKind: "digitalocean",
        runnerVersion,
        filesystemPolicyKind: project,
      });
      expect(reason).toContain("must be reprovisioned");
      expect(reason).toContain("`isolated: true`");
    }
    // A current runner is the private DigitalOcean runtime's (the edition's runner stub admits none).
  });

  test("Vercel and the host never depend on a droplet runner", () => {
    for (const runtimeBackendKind of ["vercel", "host"] as const) {
      expect(
        sharedTreeSubAgentRefusal({ runtimeBackendKind, runnerVersion: null, filesystemPolicyKind: project }),
      ).toBeNull();
    }
  });

  test("a legacy task-mode chat is refused with the isolated alternative, on every runtime", () => {
    for (const runtimeBackendKind of ["vercel", "host", "digitalocean"] as const) {
      const reason = sharedTreeSubAgentRefusal({
        runtimeBackendKind,
        runnerVersion: "runner-daemon-v13",
        filesystemPolicyKind: "agent_task_v1",
      });
      expect(reason).toContain("older single-chat workspace");
      expect(reason).toContain("`isolated: true`");
    }
  });
});

describe("a stopped child", () => {
  test("reads as Stopped, is billed for the usage it reported on the way out, and is no provider failure", async () => {
    let started!: () => void;
    const childStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const child = fakeProvider("codex", (opts) =>
      (async function* () {
        yield { type: "session.started", provider: "codex", model: "gpt-6.1-sol" } as NormalizedEvent;
        started();
        await new Promise<void>((resolve) =>
          opts.abortSignal.addEventListener("abort", () => resolve(), { once: true }),
        );
        // What the interrupted adapter reports after the stop.
        yield {
          type: "session.error",
          message: "Codex ended this turn without a final response. Start a new chat.",
          operationalFailureKind: "runtime",
          usage: { inputTokens: 1200, outputTokens: 80 },
        } as NormalizedEvent;
      })(),
    );
    const events: NormalizedEvent[] = [];
    const billed: unknown[] = [];
    const observations: unknown[] = [];
    const runner = createAgentCallRunner({
      cwd: "/work",
      registry: registry({ codex: child }),
      onEvent: (event) => events.push(event),
      onChildUsage: (usage) => billed.push(usage),
      onChildProviderObservation: (observation) => observations.push(observation),
    });
    const turn = new AbortController();
    const pending = runToAnswer(handlerFor(runner, turn.signal), { prompt: "x", isolated: false });
    await childStarted;
    turn.abort();
    const outcome = await pending;

    expect(outcome).toEqual({
      ok: true,
      result: {
        status: "interrupted",
        agent_id: "child-1",
        text: "Stopped",
        provider: "codex",
        model: "gpt-6.1-sol",
        starts_left: 7,
      },
    });
    expect(events.find((event) => event.type === "subagent.errored")).toMatchObject({ message: "Stopped" });
    expect(billed).toEqual([
      expect.objectContaining({
        billingOccurrenceKey: `run_agent:${TURN}:child-1`,
        provider: "codex",
        inputTokens: 1200,
        outputTokens: 80,
      }),
    ]);
    // No observation at all: even a clean one would lift a Cursor cooldown a real failure started.
    expect(observations).toEqual([]);
  });
});

describe("run_agent turn host lifecycle", () => {
  test("ending the turn aborts every running child and waits for it before returning", async () => {
    let started!: () => void;
    const childStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const child = waitingChild("codex", () => started());
    const runner = createAgentCallRunner({ cwd: "/work", registry: registry({ codex: child }) });
    const registry_ = createRunAgentTurnRegistry();
    const host = registerRunAgentTurnHost(
      { registry: registry_, usage: createRunAgentTurnUsage(), resolveRoute: async () => ({ ok: true, route: CODEX }) },
      { sessionId: "s", turnMessageId: TURN, runner, turnSignal: new AbortController().signal },
    );
    let settled = false;
    const call = runToAnswer((request, signal) => registry_.get(TURN)?.run(request, signal), {
      prompt: "x",
      isolated: false,
    }).then((outcome) => {
      settled = true;
      return outcome;
    });
    await childStarted;
    await host.stop();
    // stop() returned only after the child settled, and the turn no longer serves the tool.
    expect(settled).toBe(true);
    const outcome = await call;
    expect(outcome?.ok && outcome.result.status).toBe("interrupted");
    expect(child.interrupts).toBeGreaterThan(0);
    expect(registry_.get(TURN)).toBeUndefined();
  });

  test("a stuck child does not hold the turn's end past the bounded wait", async () => {
    const stuck = fakeProvider("codex", () =>
      (async function* () {
        await new Promise(() => undefined);
        yield { type: "session.completed" } as NormalizedEvent;
      })(),
    );
    const runner = createAgentCallRunner({ cwd: "/work", registry: registry({ codex: stuck }) });
    const registry_ = createRunAgentTurnRegistry();
    const host = registerRunAgentTurnHost(
      { registry: registry_, usage: createRunAgentTurnUsage(), resolveRoute: async () => ({ ok: true, route: CODEX }) },
      { sessionId: "s", turnMessageId: TURN, runner, turnSignal: new AbortController().signal, stopWaitMs: 30 },
    );
    void registry_.get(TURN)?.run({ prompt: "x", isolated: false }, new AbortController().signal);
    await Bun.sleep(5);
    const startedAt = Date.now();
    await host.stop();
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  test("the caps belong to the turn: a recovery re-registration does not reset them", async () => {
    const runner = createAgentCallRunner({
      cwd: "/work",
      registry: registry({ codex: fakeProvider("codex", () => emit([{ type: "session.completed" }])) }),
      prepareChildWorkspace: async () => ({ cwd: "/tmp/copy", cleanup: async () => undefined }),
    });
    const registry_ = createRunAgentTurnRegistry();
    const hostInput = {
      registry: registry_,
      usage: createRunAgentTurnUsage(),
      resolveRoute: async () => ({ ok: true as const, route: CODEX }),
    };
    const turn = { sessionId: "s", turnMessageId: TURN, runner, turnSignal: new AbortController().signal };
    const first = registerRunAgentTurnHost(hostInput, turn);
    for (let index = 0; index < MAX_RUN_AGENT_CALLS_PER_TURN; index++) {
      await runToAnswer((call, signal) => registry_.get(TURN)?.run(call, signal), {
        prompt: `x${index}`,
        isolated: true,
      });
    }
    await first.stop();
    registerRunAgentTurnHost(hostInput, turn);
    const refused = await runToAnswer((call, signal) => registry_.get(TURN)?.run(call, signal), {
      prompt: "one more",
      isolated: true,
    });
    expect(refused?.ok).toBe(false);
  });

  test("a writer still queued for the shared-tree lock when the turn stops starts nothing", async () => {
    const runs: ProviderRunOpts[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let routeCalls = 0;
    let claims = 0;
    const child = fakeProvider(
      "codex",
      () =>
        (async function* () {
          await gate;
          yield { type: "session.completed" } as NormalizedEvent;
        })(),
      runs,
    );
    const runner = createAgentCallRunner({
      cwd: "/work",
      registry: registry({ codex: child }),
      resolveChildExecutionRoute: async (request) => {
        routeCalls += 1;
        return {
          requestedProvider: "codex",
          effectiveProvider: "codex",
          effectiveModel: request.requestedModel,
          reason: "explicit_binding",
        };
      },
      beforeChildRun: () => {
        claims += 1;
        return true;
      },
    });
    const turn = new AbortController();
    const handler = handlerFor(runner, turn.signal);
    const firstWriter = runToAnswer(handler, { prompt: "a", isolated: false });
    await Bun.sleep(5);
    const secondWriter = runToAnswer(handler, { prompt: "b", isolated: false });
    await Bun.sleep(5);
    turn.abort();
    release();
    await firstWriter;
    const outcome = await secondWriter;
    expect(outcome.ok && outcome.result.status).toBe("interrupted");
    expect(runs).toHaveLength(1);
    expect(routeCalls).toBe(1);
    expect(claims).toBe(1);
  });

  test("a writer still queued when the turn ends leaves a visible Stopped at once, not after the writer ahead", async () => {
    let releaseFirst!: () => void;
    // The writer ahead ignores the stop until released, as a slow stop does.
    const firstHolds = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const lifecycle: NormalizedEvent[] = [];
    const child = fakeProvider("codex", (opts) =>
      (async function* () {
        if (opts.prompt === "a") await firstHolds;
        yield { type: "session.completed" } as NormalizedEvent;
      })(),
    );
    const runner = createAgentCallRunner({
      cwd: "/work",
      registry: registry({ codex: child }),
      onEvent(event) {
        if (event.type.startsWith("subagent.")) lifecycle.push(event);
      },
    });
    const turn = new AbortController();
    const handler = handlerFor(runner, turn.signal);
    await handler({ prompt: "a", isolated: false }, new AbortController().signal);
    const queued = await handler({ prompt: "b", isolated: false }, new AbortController().signal);
    expect(queued.ok && queued.result.text).toBe(RUN_AGENT_QUEUED_START_TEXT);

    turn.abort();
    const stopped = await handler({ agent_id: "child-2" }, new AbortController().signal);
    expect(stopped.ok && stopped.result).toMatchObject({ status: "interrupted", text: "Stopped" });
    expect(lifecycle.filter((event) => "subagentId" in event && event.subagentId === "child-2")).toEqual([
      { type: "subagent.errored", agentName: "Codex", subagentId: "child-2", message: "Stopped", model: CODEX.model },
    ]);
    releaseFirst();
  });
});

describe("runAgentQueuedWaitText", () => {
  test("names how long it has queued and what still happens to it, without a promised bound", () => {
    expect(runAgentQueuedWaitText(45_400)).toStartWith("Queued for 45s, not started yet:");
    expect(runAgentQueuedWaitText(-5)).toStartWith("Queued for 0s,");
    // It cannot be cancelled alone, so it never suggests doing the work in parallel, and promises no bound.
    expect(runAgentQueuedWaitText(125_000)).toBe(
      "Queued for 2m 5s, not started yet: another sub-agent is writing in this project folder, and sub-agents that write there run one at a time. Wait again with the same agent_id. It cannot be cancelled on its own: once the folder is free it starts and works on the files it was given, unless your turn ends first, or Studio's balance runs out for a Studio-funded sub-agent; either stops it.",
    );
    expect(runAgentQueuedWaitText(125_000)).not.toContain("do the work yourself");
    expect(runAgentQueuedWaitText(125_000)).not.toContain("minutes");
  });
});

describe("worker Cursor-first hook", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  test("a run_agent request for codex is never rerouted to Cursor", async () => {
    process.env.CURSOR_ROUTING_ENABLED = "true";
    process.env.CURSOR_PROVIDER_ENABLED = "true";
    process.env.CURSOR_ROUTE_IN_ISOLATED = "true";
    const hooks = createCursorFusionWorkerHooks({
      sessionId: "s",
      messageId: TURN,
      attemptIndex: 1,
      taskProjectId: null,
      abort: () => undefined,
      signal: new AbortController().signal,
      onPaused: () => undefined,
      rootBudgetPaused: false,
      prompt: "x",
      hasVideoContext: false,
      hasImageAttachment: false,
      skillSlugs: [],
      bindingLocked: false,
      runtimeBackendKind: "vercel",
      recordChildSpend: () => undefined,
      requestBudgetPauseIfNeeded: () => undefined,
      sessionCostGuardEnabled: false,
      observeAdminCost: () => undefined,
      studioUsageCtx: {} as never,
      thinProviderId: null,
      log: { warn: () => undefined, info: () => undefined, error: () => undefined } as never,
    });
    const request = { requestedProvider: "codex" as const, requestedModel: "gpt-6.1-sol" };
    expect(await hooks.resolveAgentCallExecutionRoute({ ...request, exactProvider: true })).toMatchObject({
      effectiveProvider: "codex",
      effectiveModel: "gpt-6.1-sol",
      reason: "explicit_binding",
    });
    expect((await hooks.resolveAgentCallExecutionRoute(request)).reason).not.toBe("explicit_binding");
  });
});
