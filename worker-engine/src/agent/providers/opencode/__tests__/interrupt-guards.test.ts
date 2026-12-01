// worker-engine/src/agent/providers/opencode/__tests__/interrupt-guards.test.ts
//
// The in-sandbox opencode CLI is spawned detached: `sandbox.runCommandDetached`
// resolves once the runner has accepted the spawn, and the CLI's first log
// chunk can arrive an arbitrary amount of time later. Stop firing in that gap —
// after "generator started", before "first CLI output" — must still kill the
// CLI. This file proves the three points in that window: before the spawn
// call, right after it resolves, and via `interrupt()` directly (never routed
// through the log loop, which cannot run until a chunk arrives).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { DetachedCommand, SandboxHandle } from "../../../../sandbox/backend.ts";
import { providerOutputTestPolicy, withProviderOutputFiles } from "../../__tests__/provider-output-fixture.ts";
import type { NormalizedEvent } from "../../normalized-event.ts";
import type { ProviderRunOpts } from "../../provider.ts";
import { OpenCodeProvider } from "../adapter.ts";

const PROXY_BASE = "https://studio.example.com";
const TASK_CWD = "/workspace/artifacts/44444444-4444-4444-8444-444444444444";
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
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function runOpts(overrides: Partial<ProviderRunOpts> = {}): ProviderRunOpts {
  return {
    cwd: TASK_CWD,
    filesystemPolicy: providerOutputTestPolicy(TASK_CWD),
    prompt: "Do it",
    providerSessionId: null,
    abortSignal: new AbortController().signal,
    sandboxProxyToken: "sbx_token",
    sandboxProxyTokens: SANDBOX_PROXY_TOKENS,
    ...overrides,
  };
}

async function collect(events: AsyncIterable<NormalizedEvent>): Promise<NormalizedEvent[]> {
  const out: NormalizedEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

/** A minimal SandboxHandle stub; only `runCommandDetached` is overridden per test. */
function baseHandle(runCommandDetached: SandboxHandle["runCommandDetached"]): SandboxHandle {
  return withProviderOutputFiles<SandboxHandle>({
    name: "fake",
    workspaceRoot: "/workspace",
    isPersistent: true,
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
    runCommandDetached,
    async stop() {},
    async destroy() {},
    async extendTimeout() {},
    getActiveCpuUsageMs() {
      return null;
    },
  });
}

type LogChunk = { stream: "stdout" | "stderr"; data: string };

/**
 * A log stream that yields nothing and simply ends once `released` settles.
 * The absence of any chunk is the fixture these tests are built on, so this
 * must not be replaced with a generator that yields a sentinel.
 */
function neverYieldingLogs(released: Promise<unknown>): AsyncIterable<LogChunk> {
  return {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<LogChunk>> {
          await released;
          return { done: true, value: undefined };
        },
      };
    },
  };
}

describe("opencode sandbox adapter — Stop before first output", () => {
  test("abort BEFORE spawn: the CLI is never spawned", async () => {
    let spawnCalls = 0;
    const ac = new AbortController();
    ac.abort();
    const handle = baseHandle(async (): Promise<DetachedCommand> => {
      spawnCalls++;
      throw new Error("must not spawn: turn was already aborted");
    });
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    const events = await collect(provider.run(runOpts({ sandbox: handle, abortSignal: ac.signal })).events);

    expect(spawnCalls).toBe(0);
    // Nothing is spawned and nothing terminal is synthesized for an
    // already-dead turn.
    expect(events.some((e) => e.type === "session.completed")).toBe(false);
  });

  test("abort AFTER spawn but before any log chunk: the detached command is terminated", async () => {
    const spawned = deferred<void>();
    const logsReleased = deferred<void>();
    const exited = deferred<{ exitCode: number }>();
    const termSent = deferred<void>();
    const killSignals: Array<"SIGTERM" | "SIGKILL"> = [];

    const handle = baseHandle(async (): Promise<DetachedCommand> => {
      spawned.resolve();
      return {
        cmdId: "silent-opencode",
        // Deliberately writes NO output until the
        // kill below releases it — reproducing the exact window the bug lived in:
        // spawned, but no CLI output yet. Written as a plain async iterable rather
        // than a generator because a generator that never yields is not well-formed.
        logs: () => neverYieldingLogs(logsReleased.promise),
        wait() {
          return exited.promise;
        },
        async kill(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
          killSignals.push(signal);
          if (signal === "SIGTERM") {
            termSent.resolve();
            logsReleased.resolve();
          }
        },
      };
    });

    const ac = new AbortController();
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    const run = provider.run(runOpts({ sandbox: handle, abortSignal: ac.signal }));
    const collecting = collect(run.events);

    await spawned.promise;
    // Stop fires here — after the spawn resolved, strictly before any log
    // chunk. `interruptActiveDetached` must find the command via the
    // pending/active tracking, not via the log loop.
    ac.abort();

    await termSent.promise;
    expect(killSignals).toEqual(["SIGTERM"]);

    exited.resolve({ exitCode: 143 });
    const events = await collecting;
    // Aborted before any output: no synthetic completion.
    expect(events.some((e) => e.type === "session.completed")).toBe(false);
  });

  test("interrupt() terminates the detached command directly, not via the log loop", async () => {
    const spawned = deferred<void>();
    const logsReleased = deferred<void>();
    const exited = deferred<{ exitCode: number }>();
    const killSignals: Array<"SIGTERM" | "SIGKILL"> = [];

    const handle = baseHandle(async (): Promise<DetachedCommand> => {
      spawned.resolve();
      return {
        cmdId: "silent-opencode-2",
        // Same shape as above: no chunk ever arrives, which is what proves termination
        // did not route through a log chunk.
        logs: () => neverYieldingLogs(logsReleased.promise),
        wait() {
          return exited.promise;
        },
        async kill(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
          killSignals.push(signal);
          if (signal === "SIGTERM") logsReleased.resolve();
        },
      };
    });

    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    const run = provider.run(runOpts({ sandbox: handle }));
    const collecting = collect(run.events);

    await spawned.promise;
    exited.resolve({ exitCode: 143 });
    await run.interrupt();

    expect(killSignals).toEqual(["SIGTERM"]);
    const events = await collecting;
    expect(events.some((e) => e.type === "session.completed")).toBe(false);
  });
});
