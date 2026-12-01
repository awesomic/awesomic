/**
 * Codex on the shared CLI-turn handle: what a Stop must do to a detached
 * sandbox command.
 *
 * None of this runs in CI — `.github/workflows/tests.yml` excludes the `agent`
 * area — so these are the only regression signal the layer has.
 */
import { describe, expect, test } from "bun:test";
import { AGENT_TURN_ABORT_REASONS } from "../../../../queue/agent-turn-abort-disposition.ts";
import { AGENT_FILESYSTEM_POLICY_VERSION } from "../../../../runtime/agent-filesystem-policy.ts";
import type { DetachedCommand, SandboxHandle } from "../../../../sandbox/backend.ts";
import {
  type ProviderOutputWorld,
  providerOutputTestPolicy,
  providerOutputWorld,
  withProviderOutputFiles,
} from "../../__tests__/provider-output-fixture.ts";
import type { NormalizedEvent } from "../../normalized-event.ts";
import type { ProviderRunOpts } from "../../provider.ts";
import { remoteMcpHeaderEnvName } from "../../remote-mcp-bridge.ts";
import { CodexProvider, setSandboxDiagnosticLoggerForTest } from "../adapter.ts";

const TOOL_NOTES_X_API_KEY_HEADER_ENV = remoteMcpHeaderEnvName("tool_notes", "X-Api-Key");

const CWD = "/vercel/sandbox/artifacts/44444444-4444-4444-8444-444444444444";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

type SpawnRecord = { cmd: string; args: string[]; cwd?: string; env: Record<string, string> };

/** Long enough that an unawaited `current()` read lands inside the kill RPC. */
const SLOW_KILL_RPC_MS = 400;

/**
 * A vanished sandbox must surface as fast as the failed join itself. One bounded
 * TERM/KILL sequence is 4s, so anything under this proves none was run.
 */
const VANISHED_JOIN_BOUND_MS = 2_000;

/**
 * `spawns` records only the provider CLI: the output follower, final read and
 * cleanup are served by the provider-output fixture in front of it.
 */
function fakeSandbox(
  runCommandDetached: SandboxHandle["runCommandDetached"],
  world: ProviderOutputWorld = providerOutputWorld(),
): SandboxHandle & { spawns: SpawnRecord[] } {
  const spawns: SpawnRecord[] = [];
  const sandbox = {
    name: "fake",
    workspaceRoot: CWD,
    isPersistent: false,
    spawns,
    async readFile() {
      return null;
    },
    async writeFile() {},
    async removeFile() {},
    async exists() {
      return false;
    },
    async mkdir() {},
    async runCommand() {
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    runCommandDetached(cmd, args, opts = {}) {
      spawns.push({ cmd, args, cwd: opts.cwd, env: opts.env ?? {} });
      return runCommandDetached(cmd, args, opts);
    },
    async stop() {},
    async destroy() {},
    async extendTimeout() {},
    getActiveCpuUsageMs() {
      return null;
    },
  } as SandboxHandle & { spawns: SpawnRecord[] };
  return withProviderOutputFiles(sandbox, {}, world);
}

function runSandboxCodex(
  sandbox: SandboxHandle,
  overrides: Partial<ProviderRunOpts> = {},
): ReturnType<CodexProvider["run"]> {
  // forceCli is the adapter's own CLI fallback switch; there is no other way to
  // reach the sandbox CLI path without a live Codex SDK.
  const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" });
  return provider.run({
    cwd: CWD,
    prompt: "go",
    providerSessionId: null,
    abortSignal: new AbortController().signal,
    sandbox,
    sandboxProxyToken: "test-token-abc",
    filesystemPolicy: providerOutputTestPolicy(CWD),
    ...overrides,
  });
}

describe("codex sandbox turn — Stop handoff", () => {
  test("a Stop that beats the spawn never starts the CLI", async () => {
    const sandbox = fakeSandbox(async () => {
      throw new Error("the CLI must not be spawned for an already-stopped turn");
    });
    const controller = new AbortController();
    controller.abort(AGENT_TURN_ABORT_REASONS.UserStop);

    const run = runSandboxCodex(sandbox, { abortSignal: controller.signal });
    const events: NormalizedEvent[] = [];
    for await (const event of run.events) events.push(event);

    expect(sandbox.spawns).toEqual([]);
    expect(events).toEqual([]);
  });

  test("a Stop after the first chunk terminates the command and drops later output", async () => {
    const exited = deferred<{ exitCode: number }>();
    const killSignals: Array<"SIGTERM" | "SIGKILL"> = [];
    const controller = new AbortController();
    const sandbox = fakeSandbox(
      async (): Promise<DetachedCommand> => ({
        cmdId: "stopped-codex",
        async *logs() {
          yield {
            stream: "stdout" as const,
            data: `${JSON.stringify({
              type: "item.completed",
              item: { id: "m-1", type: "agent_message", text: "before stop" },
            })}\n`,
          };
          // The Stop lands between chunks (the consumer presses it on the first
          // message); whatever the CLI emitted after it is output nobody asked
          // for and must never reach the chat.
          yield {
            stream: "stdout" as const,
            data: `${JSON.stringify({
              type: "item.completed",
              item: { id: "m-2", type: "agent_message", text: "after stop" },
            })}\n`,
          };
          await exited.promise;
        },
        wait: () => exited.promise,
        async kill(signal = "SIGTERM") {
          killSignals.push(signal);
          exited.resolve({ exitCode: 143 });
        },
      }),
    );

    const run = runSandboxCodex(sandbox, { abortSignal: controller.signal });
    const events: NormalizedEvent[] = [];
    for await (const event of run.events) {
      events.push(event);
      if (event.type === "message") controller.abort(AGENT_TURN_ABORT_REASONS.UserStop);
    }

    expect(killSignals).toEqual(["SIGTERM"]);
    const texts = events.filter((event) => event.type === "message").map((event) => event.text);
    expect(texts).toEqual(["before stop"]);
    expect(events.some((event) => event.type === "session.error")).toBe(false);
  });

  /**
   * The bug this layer exists to make impossible. `DetachedCommand.wait()` takes
   * no timeout, so a backend that never reports an exit used to turn a Stop into
   * a fresh `SandboxCommandTerminationError` thrown out of the turn loop —
   * which `isUserStopAbortCrash` cannot recognise, so the Stop was redelivered
   * instead of settling as paused (PR #2122).
   */
  test("a Stop against a command whose wait() never resolves settles bounded, with no fresh error", async () => {
    const killSignals: Array<"SIGTERM" | "SIGKILL"> = [];
    const controller = new AbortController();
    const sandbox = fakeSandbox(
      async (): Promise<DetachedCommand> => ({
        cmdId: "wedged-codex",
        async *logs() {
          yield {
            stream: "stdout" as const,
            data: `${JSON.stringify({ type: "item.completed", item: { id: "m-1", type: "agent_message", text: "hi" } })}\n`,
          };
          // One more chunk, so the loop reaches its abort check (the consumer
          // presses Stop on the first message) and runs the terminate against
          // a command that will never confirm an exit.
          yield { stream: "stdout" as const, data: "trailing\n" };
          await new Promise<void>(() => undefined);
        },
        // Never resolves — no exit is ever confirmed.
        wait: () => new Promise<{ exitCode: number }>(() => undefined),
        async kill(signal = "SIGTERM") {
          killSignals.push(signal);
        },
      }),
    );

    const run = runSandboxCodex(sandbox, { abortSignal: controller.signal });
    const startedAt = Date.now();
    let crash: unknown;
    try {
      for await (const event of run.events) {
        if (event.type === "message") controller.abort(AGENT_TURN_ABORT_REASONS.UserStop);
      }
    } catch (error) {
      crash = error;
    }

    // The point of the bound: the Stop settles with NO error at all, so nothing
    // downstream has to recognise a fresh SandboxCommandTerminationError as a
    // user Stop (PR #2122). `origin/main` threw one here.
    expect(crash).toBeUndefined();
    // Twice: the loop's own Stop, then the cleanup, which retries a termination
    // that was never confirmed rather than assuming the process died. Both are
    // bounded, and neither invents an error for the user's Stop.
    expect(killSignals).toEqual(["SIGTERM", "SIGKILL", "SIGTERM", "SIGKILL"]);
    // Two bounded four-stage sequences, plus slack for a loaded machine.
    expect(Date.now() - startedAt).toBeLessThan(20_000);
  }, 30_000);

  /**
   * `current()` is only a state test AFTER `interrupt()` resolves. Here the
   * command has ALREADY exited cleanly; only the backend's kill RPC is slow, so
   * the handle still holds it for the length of that RPC. Reading `current()`
   * unawaited turns that latency into "the Stop went unconfirmed" and skips the
   * exit disposition — dropping the incomplete-completion `session.error`
   * `origin/main` emitted for a turn that ended with no terminal event.
   */
  test("a Stop against a command that confirms a moment later still runs the exit disposition", async () => {
    const killSignals: Array<"SIGTERM" | "SIGKILL"> = [];
    const controller = new AbortController();
    const sandbox = fakeSandbox(
      async (): Promise<DetachedCommand> => ({
        cmdId: "slow-kill-codex",
        async *logs() {
          yield {
            stream: "stdout" as const,
            data: `${JSON.stringify({ type: "item.completed", item: { id: "r-1", type: "reasoning", text: "hm" } })}\n`,
          };
          // The Stop lands (the consumer presses it on the first event) as the
          // CLI's output ends; the process is already gone.
        },
        // Already exited — nothing about this turn is indeterminate.
        async wait() {
          return { exitCode: 0 };
        },
        // Only the control-plane kill call is slow.
        async kill(signal = "SIGTERM") {
          await Bun.sleep(SLOW_KILL_RPC_MS);
          killSignals.push(signal);
        },
      }),
    );

    const events: NormalizedEvent[] = [];
    for await (const event of runSandboxCodex(sandbox, { abortSignal: controller.signal }).events) {
      events.push(event);
      controller.abort(AGENT_TURN_ABORT_REASONS.UserStop);
    }

    expect(killSignals).toEqual(["SIGTERM"]);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "session.error", recoverable: true, message: expect.any(String) }),
    );
  }, 15_000);

  /**
   * The join is where the turn observes the command's own exit. A vanished
   * sandbox fails it with the 410-shaped error `queue/sandbox-stream-recovery.ts`
   * matches to replay the turn. Leaving the command on the handle when the join
   * throws sends a full four-stage terminate into a sandbox that just reported
   * itself gone, and delays that envelope by the length of the sequence.
   */
  test("a join that throws retires the command instead of terminating a vanished sandbox", async () => {
    const killSignals: Array<"SIGTERM" | "SIGKILL"> = [];
    const sandbox = fakeSandbox(
      async (): Promise<DetachedCommand> => ({
        cmdId: "vanished-codex",
        async *logs() {
          yield {
            stream: "stdout" as const,
            data: `${JSON.stringify({
              type: "item.completed",
              item: { id: "m-1", type: "agent_message", text: "before the sandbox vanished" },
            })}\n`,
          };
        },
        wait: () => Promise.reject(Object.assign(new Error("sandbox vanished"), { response: { status: 410 } })),
        async kill(signal = "SIGTERM") {
          killSignals.push(signal);
        },
      }),
    );

    const startedAt = Date.now();
    let crash: unknown;
    try {
      for await (const _event of runSandboxCodex(sandbox).events) {
        // drain
      }
    } catch (error) {
      crash = error;
    }

    // Wrapped so vanished-sandbox recovery keeps reading its transport status.
    expect(((crash as Error).cause as Error).message).toBe("sandbox vanished");
    expect(killSignals).toEqual([]);
    expect(Date.now() - startedAt).toBeLessThan(VANISHED_JOIN_BOUND_MS);
  }, 30_000);

  test("argv, cwd and env stay adapter-supplied through the handle", async () => {
    const sandbox = fakeSandbox(
      async (): Promise<DetachedCommand> => ({
        cmdId: "argv-codex",
        async *logs() {
          yield { stream: "stdout" as const, data: `${JSON.stringify({ type: "thread.started" })}\n` };
        },
        async wait() {
          return { exitCode: 0 };
        },
        async kill() {},
      }),
    );

    for await (const _event of runSandboxCodex(sandbox).events) {
      // drain
    }

    expect(sandbox.spawns).toHaveLength(1);
    const spawn = sandbox.spawns[0] as SpawnRecord;
    expect(spawn.cmd).toBe("sh");
    expect(spawn.args).toContain("codex");
    expect(spawn.args).not.toContain("--cd");
    expect(spawn.cwd).toBe(CWD);
    expect(spawn.env.CODEX_HOME).toBeTruthy();
  });

  test("routes the root CLI through the opaque provider generation", async () => {
    const projectRoot = "/vercel/sandbox/artifacts/projects/project";
    // The CLI launches in the generation; its output files live in the sandbox.
    const world = providerOutputWorld();
    const sandbox = fakeSandbox(async () => {
      throw new Error("the ordinary sandbox lane must not receive a personal-provider launch");
    }, world);
    const launches: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
    const receipt = { state: "empty" as const };
    const providerProcessGeneration = withProviderOutputFiles(
      {
        async runCommandDetached(cmd: string, args: string[], opts: { cwd?: string } = {}) {
          launches.push({ cmd, args, cwd: opts.cwd });
          return {
            cmdId: "generation-codex",
            async *logs() {
              yield { stream: "stdout" as const, data: `${JSON.stringify({ type: "thread.started" })}\n` };
            },
            wait: async () => ({ exitCode: 0 }),
            kill: async () => undefined,
          };
        },
        drain: async () => receipt,
        accepts: (candidate: unknown) => candidate === receipt,
      },
      {},
      world,
    );

    for await (const _event of runSandboxCodex(sandbox, {
      cwd: projectRoot,
      providerProcessGeneration,
      chatContextRoot: "/vercel/sandbox/artifacts/context/session",
      filesystemPolicy: {
        version: AGENT_FILESYSTEM_POLICY_VERSION,
        kind: "agent_project_and_context_v1",
        projectRoot,
        contextRoot: "/vercel/sandbox/artifacts/context/session",
        temporaryRoot: "/vercel/sandbox/artifacts/.somic-runtimes/turn",
        runtimeReadExecuteRoots: ["/usr", "/bin", "/lib"],
        authReadRoots: [],
      },
    }).events) {
      // drain
    }

    expect(sandbox.spawns).toEqual([]);
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({ cmd: "sh", cwd: projectRoot });
  });
});

describe("codex sandbox turn — custom proxy", () => {
  const PROXY_AUTH: NonNullable<ProviderRunOpts["providerAuth"]> = {
    source: "custom_proxy",
    provider: "codex",
    baseUrl: "https://proxy.example.com",
    token: "proxy-secret-token-1234",
    redactionValues: ["proxy-secret-token-1234"],
  };

  test("the CLI gets the proxy provider block in argv and only the token in env; the Somic LLM broker stays out", async () => {
    const sandbox = fakeSandbox(
      async (): Promise<DetachedCommand> => ({
        cmdId: "proxy-codex",
        async *logs() {
          yield { stream: "stdout" as const, data: `${JSON.stringify({ type: "thread.started" })}\n` };
          yield { stream: "stdout" as const, data: `${JSON.stringify({ type: "turn.completed" })}\n` };
        },
        async wait() {
          return { exitCode: 0 };
        },
        async kill() {},
      }),
    );

    for await (const _event of runSandboxCodex(sandbox, {
      providerAuth: PROXY_AUTH,
      sandboxProxyTokens: {
        sessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeee01",
        turnId: "11111111-2222-4333-8444-555555555555",
        llmOpenai: "sbx_openai_broker",
        llmAnthropic: "sbx_anthropic_broker",
        llmCursor: "sbx_cursor",
        llmOpenrouter: "sbx_openrouter",
        openrouterImage: "unused-image",
        templatesRag: "unused-templates",
        videoStudio: "unused-video",
        appRuntime: "unused-app",
      },
    }).events) {
      // drain
    }

    const spawn = sandbox.spawns[0] as SpawnRecord;
    const argv = spawn.args.join(" ");
    expect(argv).toContain('model_provider="custom_proxy"');
    expect(argv).toContain('model_providers.custom_proxy.base_url="https://proxy.example.com/v1"');
    expect(argv).not.toContain("somic_sandbox_proxy");
    expect(argv).not.toContain("x-somic-runtime-session-id");
    expect(argv).not.toContain("proxy-secret-token-1234");
    expect(spawn.env.OPENAI_API_KEY).toBe("proxy-secret-token-1234");
    expect(spawn.env.OPENAI_BASE_URL).toBeUndefined();
    expect(spawn.env.SOMIC_PROXY_TOKEN).toBe("test-token-abc");
    expect(spawn.env.CODEX_HOME).toBeTruthy();
    expect(spawn.env.PLAYWRIGHT_BROWSERS_PATH).toBeUndefined();
    expect(Object.values(spawn.env)).not.toContain("sbx_openai_broker");
  });

  test("a bare proxy token in stderr reaches no sink: durable entry, thrown error, sandbox logger", async () => {
    const entries: string[] = [];
    const logged: string[] = [];
    setSandboxDiagnosticLoggerForTest((input) => logged.push(input.diagnostics));
    const sandbox = fakeSandbox(
      async (): Promise<DetachedCommand> => ({
        cmdId: "proxy-codex-fail",
        async *logs() {
          yield { stream: "stderr" as const, data: "proxy rejected token lb-fake-proxy-value-9f3\n" };
          yield { stream: "stderr" as const, data: "retrying with lb_plain_" };
          yield { stream: "stderr" as const, data: "secret_9f3 once more\n" };
        },
        async wait() {
          return { exitCode: 1 };
        },
        async kill() {},
      }),
    );
    let thrown = "";
    try {
      for await (const _event of runSandboxCodex(sandbox, {
        providerAuth: { ...PROXY_AUTH, token: "lb-fake-proxy-value-9f3", redactionValues: ["lb-fake-proxy-value-9f3"] },
        onCliDiagnostic: (entry) => entries.push(entry.diagnostics),
      }).events) {
        // drain
      }
    } catch (error) {
      thrown = String(error);
    } finally {
      setSandboxDiagnosticLoggerForTest(null);
    }
    expect(thrown).toContain("codex CLI (sandbox)");
    expect(entries.length).toBeGreaterThan(0);
    expect(logged.length).toBeGreaterThan(0);
    for (const text of [thrown, ...entries, ...logged]) expect(text).not.toContain("lb-fake-proxy-value-9f3");
    expect(entries.join("\n")).toContain("[REDACTED]");
  });
});

describe("codex sandbox turn — installed remote apps", () => {
  test("sandbox Codex config carries the url entry with env header refs and only approved tools", async () => {
    const completed = `${JSON.stringify({
      type: "item.completed",
      item: { id: "m-1", type: "agent_message", text: "done" },
    })}\n${JSON.stringify({ type: "turn.completed" })}\n`;
    const sandbox = fakeSandbox(
      async (): Promise<DetachedCommand> => ({
        cmdId: "remote-app-codex",
        async *logs() {
          yield { stream: "stdout" as const, data: completed };
        },
        wait: async () => ({ exitCode: 0 }),
        kill: async () => undefined,
      }),
    );
    const run = runSandboxCodex(sandbox, {
      mcpServers: {
        tool_notes: { type: "http", url: "https://notes.example.test/mcp", headers: { "X-Api-Key": "notes-secret" } },
      } as unknown as NonNullable<ProviderRunOpts["mcpServers"]>,
      allowedTools: ["Read", "mcp__tool_notes__search"],
      disallowedTools: ["mcp__tool_notes__purge"],
    });
    for await (const _event of run.events) void _event;

    const spawn = sandbox.spawns[0];
    const argv = spawn?.args.join(" ") ?? "";
    expect(argv).toContain('mcp_servers.tool_notes.url="https://notes.example.test/mcp"');
    expect(argv).toContain(`mcp_servers.tool_notes.env_http_headers.X-Api-Key="${TOOL_NOTES_X_API_KEY_HEADER_ENV}"`);
    expect(argv).toContain('mcp_servers.tool_notes.enabled_tools=["search"]');
    expect(argv).not.toContain("purge");
    expect(argv).not.toContain("notes-secret");
    expect(argv).not.toContain("mcp-remote-proxy");
    expect(argv).toContain('shell_environment_policy.exclude=["SOMIC_MCP_HEADER_*"]');
    // Without this, Codex's shell snapshot replays the excluded names into the agent's env.
    expect(argv).toContain("features.shell_snapshot=false");
    expect(spawn?.env[TOOL_NOTES_X_API_KEY_HEADER_ENV]).toBe("notes-secret");
  });
});
