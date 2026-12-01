/**
 * OpenCode on the shared CLI-turn handle: what a Stop must do to a detached
 * sandbox command, what an UNCONFIRMED kill must not do to the turn, and what
 * must happen to the CLI when the consumer walks away from the generator.
 *
 * OpenCode's own terminate ended in a bare `await command.wait()`, and
 * `DetachedCommand.wait()` takes no timeout — a backend that never reported an
 * exit pinned the Stop open forever. The shared terminate bounds that, and the
 * fences here are what stop the turn re-joining an exit that is never coming.
 *
 * None of this runs in CI — `.github/workflows/tests.yml` excludes the `agent`
 * area — so these are the only regression signal the layer has.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AGENT_TURN_ABORT_REASONS } from "../../../../queue/agent-turn-abort-disposition.ts";
import { isUserStopAbortCrash } from "../../../../queue/agent-turn-crash-disposition.ts";
import type { DetachedCommand, SandboxHandle } from "../../../../sandbox/backend.ts";
import { providerOutputTestPolicy, withProviderOutputFiles } from "../../__tests__/provider-output-fixture.ts";
import type { NormalizedEvent } from "../../normalized-event.ts";
import type { ProviderRunOpts } from "../../provider.ts";
import { OpenCodeProvider } from "../adapter.ts";

const CWD = "/workspace/artifacts/44444444-4444-4444-8444-444444444444";
const PROXY_BASE = "https://studio.example.com";
const SANDBOX_PROXY_TOKENS = {
  browser: "sbx_browser",
  llmOpenai: "sbx_openai",
  llmAnthropic: "sbx_anthropic",
  llmCursor: "sbx_cursor",
  llmOpenrouter: "sbx_openrouter_llm",
  openrouterImage: "sbx_openrouter_image",
  templatesRag: "sbx_templates",
  videoStudio: "sbx_video_studio",
  appRuntime: "sbx_app",
};

let savedProxyBase: string | undefined;
beforeAll(() => {
  savedProxyBase = process.env.SANDBOX_PROXY_PUBLIC_BASE_URL;
  process.env.SANDBOX_PROXY_PUBLIC_BASE_URL = PROXY_BASE;
});
afterAll(() => {
  if (savedProxyBase === undefined) delete process.env.SANDBOX_PROXY_PUBLIC_BASE_URL;
  else process.env.SANDBOX_PROXY_PUBLIC_BASE_URL = savedProxyBase;
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

/**
 * A vanished sandbox must surface as fast as the failed join itself. One bounded
 * TERM/KILL sequence is 4s, so anything under this proves none was run.
 */
const VANISHED_JOIN_BOUND_MS = 2_000;

/** Kill-RPC latency, so the terminate is still in flight when the fence runs. */
const KILL_RPC_LATENCY_MS = 50;

/** One opencode CLI stdout line that maps to a visible assistant message. */
const textLine = (text: string, sessionID = "ses_a"): string =>
  `${JSON.stringify({ type: "text", sessionID, part: { type: "text", text } })}\n`;
type SpawnRecord = { cmd: string; args: string[]; cwd?: string; env: Record<string, string> };

function fakeSandbox(
  runCommandDetached: SandboxHandle["runCommandDetached"],
): SandboxHandle & { spawns: SpawnRecord[] } {
  const spawns: SpawnRecord[] = [];
  return withProviderOutputFiles({
    name: "fake",
    workspaceRoot: "/workspace",
    isPersistent: true,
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
  } as SandboxHandle & { spawns: SpawnRecord[] });
}

function runSandboxOpenCode(sandbox: SandboxHandle, overrides: Partial<ProviderRunOpts> = {}) {
  const provider = new OpenCodeProvider({ command: "opencode", env: {} });
  return provider.run({
    cwd: CWD,
    filesystemPolicy: providerOutputTestPolicy(CWD),
    prompt: "go",
    providerSessionId: null,
    abortSignal: new AbortController().signal,
    sandbox,
    sandboxProxyToken: "sbx_token",
    sandboxProxyTokens: SANDBOX_PROXY_TOKENS,
    ...overrides,
  });
}

async function drainCatching(events: AsyncIterable<NormalizedEvent>, onEvent?: (event: NormalizedEvent) => void) {
  const collected: NormalizedEvent[] = [];
  let crash: unknown;
  try {
    for await (const event of events) {
      collected.push(event);
      onEvent?.(event);
    }
  } catch (error) {
    crash = error;
  }
  return { collected, crash };
}

describe("opencode sandbox turn — Stop handoff", () => {
  test("a Stop that beats the spawn never starts the CLI", async () => {
    const sandbox = fakeSandbox(async () => {
      throw new Error("the CLI must not be spawned for an already-stopped turn");
    });
    const controller = new AbortController();
    controller.abort(AGENT_TURN_ABORT_REASONS.UserStop);

    const { collected, crash } = await drainCatching(
      runSandboxOpenCode(sandbox, { abortSignal: controller.signal }).events,
    );

    expect(crash).toBeUndefined();
    expect(sandbox.spawns).toEqual([]);
    expect(collected.some((event) => event.type === "session.completed")).toBe(false);
  });

  test("a Stop while the spawn is still in flight terminates the command it produces", async () => {
    const spawnReleased = deferred<void>();
    const exited = deferred<{ exitCode: number }>();
    const killSignals: Array<"SIGTERM" | "SIGKILL"> = [];
    const controller = new AbortController();
    const sandbox = fakeSandbox(async (): Promise<DetachedCommand> => {
      // The Stop lands HERE — after `runCommandDetached` was called, strictly
      // before its promise resolves. Nothing is tracking a handle yet.
      controller.abort(AGENT_TURN_ABORT_REASONS.UserStop);
      await spawnReleased.promise;
      return {
        cmdId: "inflight-opencode",
        logs: () => ({
          [Symbol.asyncIterator]: () => ({ next: () => never<IteratorResult<never>>() }),
        }),
        wait: () => exited.promise,
        async kill(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
          killSignals.push(signal);
          exited.resolve({ exitCode: 143 });
        },
      };
    });

    const draining = drainCatching(runSandboxOpenCode(sandbox, { abortSignal: controller.signal }).events);
    spawnReleased.resolve();
    const { crash } = await draining;

    expect(crash).toBeUndefined();
    expect(killSignals).toEqual(["SIGTERM"]);
  });

  /**
   * Pins the fence's contract, NOT a reproduced regression. `current()` only
   * means "the exit was never confirmed" once `interrupt()` has RESOLVED, so
   * the fence awaits it — matching the Codex sibling. This asserts the post-fix
   * invariant: a Stop landing after log EOF against a promptly confirmed exit
   * runs exactly ONE bounded sequence and still never becomes an error.
   */
  test("a Stop that lands after log EOF treats a promptly confirmed exit as confirmed", async () => {
    const exited = deferred<{ exitCode: number }>();
    const killSignals: Array<"SIGTERM" | "SIGKILL"> = [];
    const controller = new AbortController();
    const sandbox = fakeSandbox(
      async (): Promise<DetachedCommand> => ({
        cmdId: "eof-then-stop-opencode",
        async *logs() {
          // The CLI writes its last line and closes its output; the Stop lands
          // once the user has seen that line — the ordering the fence must survive.
          yield { stream: "stdout" as const, data: textLine("done streaming") };
        },
        wait: () => exited.promise,
        async kill(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
          killSignals.push(signal);
          // Real kill-RPC latency, so the terminate is still in flight when the
          // fence runs; the CLI then confirms its exit.
          await new Promise((resolve) => setTimeout(resolve, KILL_RPC_LATENCY_MS));
          exited.resolve({ exitCode: 143 });
        },
      }),
    );

    const { collected, crash } = await drainCatching(
      runSandboxOpenCode(sandbox, { abortSignal: controller.signal }).events,
      (event) => {
        if (event.type === "message") controller.abort(AGENT_TURN_ABORT_REASONS.UserStop);
      },
    );

    expect(crash).toBeUndefined();
    // One bounded sequence, confirmed at the first stage — no escalation and no
    // second sequence from the cleanup.
    expect(killSignals).toEqual(["SIGTERM"]);
    expect(collected.filter((event) => event.type === "message").map((event) => event.text)).toEqual([
      "done streaming",
    ]);
    expect(collected.some((event) => event.type === "session.error")).toBe(false);
  });

  test("a Stop after the first chunk terminates the command and drops later output", async () => {
    const exited = deferred<{ exitCode: number }>();
    const stopped = deferred<void>();
    const killSignals: Array<"SIGTERM" | "SIGKILL"> = [];
    const controller = new AbortController();
    const sandbox = fakeSandbox(
      async (): Promise<DetachedCommand> => ({
        cmdId: "stopped-opencode",
        async *logs() {
          yield { stream: "stdout" as const, data: textLine("before stop") };
          // Whatever the CLI wrote after the Stop is output nobody asked for
          // and must never reach the chat.
          await stopped.promise;
          yield { stream: "stdout" as const, data: textLine("after stop") };
          await exited.promise;
        },
        wait: () => exited.promise,
        async kill(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
          killSignals.push(signal);
          exited.resolve({ exitCode: 143 });
        },
      }),
    );

    const { collected, crash } = await drainCatching(
      runSandboxOpenCode(sandbox, { abortSignal: controller.signal }).events,
      (event) => {
        // The Stop lands once the user has seen the first line.
        if (event.type !== "message") return;
        controller.abort(AGENT_TURN_ABORT_REASONS.UserStop);
        stopped.resolve();
      },
    );

    expect(crash).toBeUndefined();
    expect(killSignals).toEqual(["SIGTERM"]);
    const texts = collected.filter((event) => event.type === "message").map((event) => event.text);
    expect(texts).toEqual(["before stop"]);
    expect(collected.some((event) => event.type === "session.error")).toBe(false);
  });

  /**
   * The bug this layer exists to make impossible. OpenCode's terminate ended in
   * an unbounded `await command.wait()`, so a backend that never reports an exit
   * pinned the Stop open forever — and the turn then re-joined that same
   * never-resolving wait through `detachedStream.wait()`.
   */
  test("a Stop against a command whose wait() never resolves settles bounded, with no fresh error", async () => {
    const killSignals: Array<"SIGTERM" | "SIGKILL"> = [];
    const controller = new AbortController();
    const sandbox = fakeSandbox(
      async (): Promise<DetachedCommand> => ({
        cmdId: "wedged-opencode",
        async *logs() {
          yield { stream: "stdout" as const, data: textLine("streamed") };
          controller.abort(AGENT_TURN_ABORT_REASONS.UserStop);
          // One more chunk, so the loop reaches its abort check and runs the
          // terminate against a command that will never confirm an exit.
          yield { stream: "stdout" as const, data: "trailing\n" };
          await never<void>();
        },
        // Never resolves — no exit is ever confirmed.
        wait: () => never<{ exitCode: number }>(),
        async kill(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
          killSignals.push(signal);
        },
      }),
    );

    const startedAt = Date.now();
    const { collected, crash } = await drainCatching(
      runSandboxOpenCode(sandbox, { abortSignal: controller.signal }).events,
    );

    // The unconfirmed kill is a HANDLED outcome: the loop returns, it does not
    // throw a fresh error over the user's own abort reason. A fresh error here
    // is exactly what `isUserStopAbortCrash` cannot see through, which costs the
    // turn its Stop settlement.
    expect(crash).toBeUndefined();
    // `crash` is undefined here, so asserting isUserStopAbortCrash(signal, crash)
    // would be tautological — the helper returns false for undefined in every
    // state. Pin the property that actually matters instead: a FRESH error, the
    // thing the old code threw over the user's abort reason, is not recognisable
    // as the user's Stop, which is precisely how the settlement was lost.
    expect(
      isUserStopAbortCrash(controller.signal, new Error("Sandbox command did not confirm exit after termination")),
    ).toBe(false);
    // ...while the user's own abort reason still is.
    expect(isUserStopAbortCrash(controller.signal, controller.signal.reason)).toBe(true);
    expect(collected.some((event) => event.type === "session.error")).toBe(false);
    // Twice: the loop's own Stop, then the cleanup, which retries a termination
    // that was never confirmed rather than assuming the process died.
    expect(killSignals).toEqual(["SIGTERM", "SIGKILL", "SIGTERM", "SIGKILL"]);
    // Two bounded four-stage sequences, plus slack for a loaded machine.
    expect(Date.now() - startedAt).toBeLessThan(20_000);
  }, 30_000);
});

describe("opencode sandbox turn — generator lifecycle", () => {
  test("abandoning the generator terminates the detached CLI", async () => {
    const exited = deferred<{ exitCode: number }>();
    const killSignals: Array<"SIGTERM" | "SIGKILL"> = [];
    const sandbox = fakeSandbox(
      async (): Promise<DetachedCommand> => ({
        cmdId: "abandoned-opencode",
        async *logs() {
          yield { stream: "stdout" as const, data: textLine("streamed") };
          // The CLI keeps running: nothing ends this stream on its own, so only
          // the generator's own cleanup can stop it.
          await never<void>();
        },
        wait: () => exited.promise,
        async kill(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
          killSignals.push(signal);
          exited.resolve({ exitCode: 143 });
        },
      }),
    );

    const run = runSandboxOpenCode(sandbox);
    // The consumer walks away mid-turn — no Stop, no interrupt() call. Without
    // the generator's `finally`, the detached CLI runs on (and keeps billing)
    // with nobody listening.
    for await (const event of run.events) {
      if (event.type === "message") break;
    }

    expect(sandbox.spawns).toHaveLength(1);
    expect(killSignals).toEqual(["SIGTERM"]);
  });

  /**
   * The join is where the turn observes the command's own exit. A vanished
   * sandbox fails it with the 410-shaped error `queue/sandbox-stream-recovery.ts`
   * matches to replay the turn. Leaving the command on the handle sends a full
   * four-stage terminate into a sandbox that just reported itself gone, and
   * delays that envelope by the length of the sequence — the error text survives
   * either way, so the cost is invisible from the message alone.
   */
  test("a join that throws retires the command instead of terminating a vanished sandbox", async () => {
    const killSignals: Array<"SIGTERM" | "SIGKILL"> = [];
    const sandbox = fakeSandbox(
      async (): Promise<DetachedCommand> => ({
        cmdId: "vanished-opencode",
        async *logs() {
          yield { stream: "stdout" as const, data: textLine("before the sandbox vanished") };
        },
        wait: () => Promise.reject(Object.assign(new Error("sandbox vanished"), { response: { status: 410 } })),
        async kill(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
          killSignals.push(signal);
        },
      }),
    );

    const startedAt = Date.now();
    const { crash } = await drainCatching(runSandboxOpenCode(sandbox).events);

    // Wrapped so vanished-sandbox recovery keeps reading its transport status.
    expect(((crash as Error).cause as Error).message).toBe("sandbox vanished");
    expect(killSignals).toEqual([]);
    expect(Date.now() - startedAt).toBeLessThan(VANISHED_JOIN_BOUND_MS);
  }, 30_000);

  test("a turn that ends on its own is never signalled by the cleanup", async () => {
    const killSignals: Array<"SIGTERM" | "SIGKILL"> = [];
    const sandbox = fakeSandbox(
      async (): Promise<DetachedCommand> => ({
        cmdId: "clean-opencode",
        async *logs() {
          yield { stream: "stdout" as const, data: textLine("all done") };
        },
        async wait() {
          return { exitCode: 0 };
        },
        async kill(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
          killSignals.push(signal);
        },
      }),
    );

    const { collected, crash } = await drainCatching(runSandboxOpenCode(sandbox).events);

    expect(crash).toBeUndefined();
    // OpenCode synthesises the terminal event the CLI never emitted.
    expect(collected.filter((event) => event.type === "session.completed")).toHaveLength(1);
    // The command is retired once its exit is joined, so the cleanup must not
    // send a signal to a process that already exited.
    expect(killSignals).toEqual([]);
  });

  test("argv, cwd and env stay adapter-supplied through the handle", async () => {
    const sandbox = fakeSandbox(
      async (): Promise<DetachedCommand> => ({
        cmdId: "argv-opencode",
        async *logs() {
          yield { stream: "stdout" as const, data: textLine("ok") };
        },
        async wait() {
          return { exitCode: 0 };
        },
        async kill() {},
      }),
    );

    await drainCatching(runSandboxOpenCode(sandbox, { providerSessionId: "ses_prev" }).events);

    expect(sandbox.spawns).toHaveLength(1);
    const spawn = sandbox.spawns[0] as SpawnRecord;
    expect(spawn.args).toEqual(expect.arrayContaining(["run", "--format", "json", "--session", "ses_prev"]));
    // No `--dir`: the workspace location rides exclusively on the spawn cwd.
    expect(spawn.args).not.toContain("--dir");
    expect(spawn.cwd).toBe(CWD);
    expect(spawn.env.OPENCODE_CONFIG_CONTENT).toBeTruthy();
  });
});
