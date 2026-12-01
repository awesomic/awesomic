import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateSandboxTokenWithScope } from "@/sandbox/proxy/tokens.ts";
import type { DetachedCommand, SandboxHandle } from "../../../../sandbox/backend.ts";
import { withProviderOutputFiles } from "../../__tests__/provider-output-fixture.ts";
import type { NormalizedEvent } from "../../normalized-event.ts";
import type { ProviderRunOpts } from "../../provider.ts";
import {
  OPENCODE_EMPTY_TURN_MESSAGE,
  OpenCodeProvider,
  opencodeCliArgs,
  opencodeProcessEnv,
  opencodeVariantForReasoningEffort,
} from "../adapter.ts";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const TURN_ID = "22222222-2222-4222-8222-222222222222";
// Every path here is created under one private temp root. A shared CI host
// already holds `/tmp/ws` and `/tmp/projects/...` from another job — often owned
// by a different user — so a fixed name fails with EACCES on the runner while
// passing on a laptop that happens to own it.
const TEST_TMP_ROOT = mkdtempSync(join(tmpdir(), "opencode-adapter-"));
const HOST_PROJECT_ROOT = join(TEST_TMP_ROOT, "projects", PROJECT_ID);
const HOST_CHAT_CONTEXT_ROOT = join(TEST_TMP_ROOT, ".somic-chat-contexts", PROJECT_ID, "chat-a");
const SANDBOX_PROJECT_ROOT = `/vercel/sandbox/artifacts/projects/${PROJECT_ID}`;
const SANDBOX_CHAT_CONTEXT_ROOT = `/vercel/sandbox/artifacts/.somic-chat-contexts/${PROJECT_ID}/chat-a`;
const SANDBOX_TEMPORARY_ROOT = `/vercel/sandbox/artifacts/.somic-agent-turns/${TURN_ID}`;

// The run path opens the turn cwd to derive provider state directories, so a
// made-up path is no longer a harmless placeholder — `/tmp/work` failed every
// streaming case with ENOENT. One real directory per run also keeps two
// workspaces testing at once from sharing it.
const WORK_ROOT = mkdtempSync(join(tmpdir(), "opencode-adapter-work-"));

let originalProxyBase: string | undefined;
beforeAll(() => {
  originalProxyBase = process.env.SANDBOX_PROXY_PUBLIC_BASE_URL;
  process.env.SANDBOX_PROXY_PUBLIC_BASE_URL = "https://studio.example.com";
});
afterAll(() => {
  rmSync(WORK_ROOT, { recursive: true, force: true });
  if (originalProxyBase === undefined) delete process.env.SANDBOX_PROXY_PUBLIC_BASE_URL;
  else process.env.SANDBOX_PROXY_PUBLIC_BASE_URL = originalProxyBase;
});

function fakeSpawn(chunks: string[], exitCode = 0, stderr = "") {
  return {
    stdout: new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    stderr: new ReadableStream<Uint8Array>({
      start(controller) {
        if (stderr) controller.enqueue(new TextEncoder().encode(stderr));
        controller.close();
      },
    }),
    exited: Promise.resolve(exitCode),
    kill() {},
  };
}

async function collect(events: AsyncIterable<NormalizedEvent>): Promise<NormalizedEvent[]> {
  const out: NormalizedEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function runOpts(overrides: Partial<ProviderRunOpts> = {}): ProviderRunOpts {
  return {
    cwd: WORK_ROOT,
    prompt: "Do it",
    providerSessionId: null,
    abortSignal: new AbortController().signal,
    ...overrides,
  };
}

function filesystemPolicy(projectRoot: string, contextRoot: string, temporaryRoot: string) {
  return {
    version: 1 as const,
    kind: "agent_project_and_context_v1" as const,
    projectRoot,
    contextRoot,
    temporaryRoot,
    runtimeReadExecuteRoots: ["/usr"],
    authReadRoots: [],
  };
}

describe("opencode CLI config", () => {
  test("builds a JSON run command for GLM 5.3 through OpenCode", () => {
    expect(opencodeCliArgs({ cwd: WORK_ROOT, prompt: "Do it" })).toEqual([
      "run",
      "--format",
      "json",
      "--model",
      "openrouter/z-ai/glm-5.3",
      "--dir",
      WORK_ROOT,
      "Do it",
    ]);
  });

  test("passes session and reasoning variant when configured", () => {
    expect(
      opencodeCliArgs({
        cwd: WORK_ROOT,
        prompt: "Continue",
        model: "z-ai/glm-5.3",
        providerSessionId: "oc-1",
        reasoningEffort: "xhigh",
      }),
    ).toEqual([
      "run",
      "--format",
      "json",
      "--model",
      "openrouter/z-ai/glm-5.3",
      "--dir",
      WORK_ROOT,
      "--variant",
      "max",
      "--session",
      "oc-1",
      "Continue",
    ]);
  });

  test("routes Kimi K3 through OpenRouter and pins Studio's fixed max variant", () => {
    expect(
      opencodeCliArgs({
        cwd: WORK_ROOT,
        prompt: "Do it",
        model: "moonshotai/kimi-k3",
        reasoningEffort: "low",
      }),
    ).toEqual([
      "run",
      "--format",
      "json",
      "--model",
      "openrouter/moonshotai/kimi-k3",
      "--dir",
      WORK_ROOT,
      "--variant",
      "max",
      "Do it",
    ]);
  });

  test("maps Awesomic reasoning efforts to OpenCode variants", () => {
    expect(opencodeVariantForReasoningEffort("low")).toBe("minimal");
    expect(opencodeVariantForReasoningEffort("medium")).toBe("medium");
    expect(opencodeVariantForReasoningEffort("high")).toBe("high");
    expect(opencodeVariantForReasoningEffort("xhigh")).toBe("max");
  });
});

describe("opencodeProcessEnv", () => {
  test("sets the OpenCode hardening defaults and honors an override", () => {
    expect(opencodeProcessEnv({})).toMatchObject({
      OPENCODE_CLIENT: "somic",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
    });
    expect(opencodeProcessEnv({ OPENCODE_DISABLE_DEFAULT_PLUGINS: "0" }).OPENCODE_DISABLE_DEFAULT_PLUGINS).toBe("0");
  });

  test("keeps base keys but drops real upstream and unrelated secrets", () => {
    const env = opencodeProcessEnv({ OPENROUTER_API_KEY: "k", PATH: "/usr/bin", DATABASE_URL: "postgres://secret" });
    expect(env.OPENROUTER_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
    expect(env.DATABASE_URL).toBeUndefined();
  });
});

describe("OpenCodeProvider.run streaming", () => {
  test("keeps host cwd at the project root while using chat-scoped OpenCode homes", async () => {
    const originalSpawn = Bun.spawn;
    let command: string[] = [];
    let capturedEnv: Record<string, string> | undefined;
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = ((
      argv: string[],
      options?: { env?: Record<string, string> },
    ) => {
      command = argv;
      capturedEnv = options?.env;
      return fakeSpawn(['{"type":"text","text":"ok"}\n']);
    }) as typeof Bun.spawn;
    mkdirSync(HOST_CHAT_CONTEXT_ROOT, { recursive: true });
    try {
      const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
      await collect(
        provider.run(
          runOpts({
            cwd: HOST_PROJECT_ROOT,
            chatContextRoot: HOST_CHAT_CONTEXT_ROOT,
          }),
        ).events,
      );

      expect(command).toContain(HOST_PROJECT_ROOT);
      expect(capturedEnv).toMatchObject({
        OPENCODE_CONFIG_DIR: `${HOST_CHAT_CONTEXT_ROOT}/.opencode`,
        XDG_CONFIG_HOME: `${HOST_CHAT_CONTEXT_ROOT}/.opencode/xdg/config`,
        XDG_DATA_HOME: `${HOST_CHAT_CONTEXT_ROOT}/.opencode/xdg/data`,
        XDG_CACHE_HOME: `${HOST_CHAT_CONTEXT_ROOT}/.opencode/xdg/cache`,
        XDG_STATE_HOME: `${HOST_CHAT_CONTEXT_ROOT}/.opencode/xdg/state`,
      });
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
      rmSync(HOST_CHAT_CONTEXT_ROOT, { recursive: true, force: true });
    }
  });

  test("keeps sandbox cwd at the project root while using chat-scoped OpenCode homes", async () => {
    let detached: { cwd?: string; env?: Record<string, string> } | undefined;
    const sandbox = withProviderOutputFiles({
      name: "opencode-test",
      workspaceRoot: "/vercel/sandbox",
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
      async runCommandDetached(
        _cmd: string,
        _args: string[],
        options: { cwd?: string; env?: Record<string, string> } = {},
      ): Promise<DetachedCommand> {
        detached = options;
        return {
          cmdId: "opencode-command",
          async *logs() {
            yield { stream: "stdout" as const, data: '{"type":"text","text":"ok"}\n' };
          },
          async wait() {
            return { exitCode: 0 };
          },
          async kill() {},
        };
      },
      async stop() {},
      async destroy() {},
      async extendTimeout() {},
      getActiveCpuUsageMs() {
        return null;
      },
    } satisfies SandboxHandle);

    const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
    await collect(
      provider.run(
        runOpts({
          cwd: SANDBOX_PROJECT_ROOT,
          sandbox,
          sandboxProxyToken: "sbx-test",
          sandboxProxyTokens: {
            llmOpenai: "sbx-openai",
            llmAnthropic: "sbx-anthropic",
            llmCursor: "sbx-cursor",
            llmOpenrouter: "sbx-openrouter",
            openrouterImage: "sbx-image",
            templatesRag: "sbx-templates",
            videoStudio: "sbx-video",
            appRuntime: "sbx-app",
          },
          chatContextRoot: SANDBOX_CHAT_CONTEXT_ROOT,
          filesystemPolicy: filesystemPolicy(SANDBOX_PROJECT_ROOT, SANDBOX_CHAT_CONTEXT_ROOT, SANDBOX_TEMPORARY_ROOT),
        }),
      ).events,
    );

    expect(detached?.cwd).toBe(SANDBOX_PROJECT_ROOT);
    expect(detached?.env).toMatchObject({
      OPENCODE_CONFIG_DIR: `../../.somic-chat-contexts/${PROJECT_ID}/chat-a/.opencode`,
      XDG_CONFIG_HOME: `../../.somic-chat-contexts/${PROJECT_ID}/chat-a/.opencode/xdg/config`,
      XDG_DATA_HOME: `../../.somic-chat-contexts/${PROJECT_ID}/chat-a/.opencode/xdg/data`,
      XDG_CACHE_HOME: `../../.somic-agent-turns/${TURN_ID}/provider-state/opencode/xdg/cache`,
      XDG_STATE_HOME: `../../.somic-chat-contexts/${PROJECT_ID}/chat-a/.opencode/xdg/state`,
    });
  });

  test("buffers NDJSON across chunk boundaries and synthesizes session.completed", async () => {
    const originalSpawn = Bun.spawn;
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = (() =>
      fakeSpawn([
        '{"type":"session.start","id":"s1"}\n{"type":"text","te',
        'xt":"Hello"}\n',
      ])) as unknown as typeof Bun.spawn;
    try {
      const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
      const events = await collect(provider.run(runOpts()).events);
      expect(events.map((event) => event.type)).toEqual([
        "session.started",
        "session.started",
        "message",
        "session.completed",
      ]);
      expect(events[1]).toMatchObject({ type: "session.started", providerSessionId: "s1" });
      expect(events[2]).toMatchObject({ type: "message", role: "assistant", text: "Hello" });
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  });

  test("sandbox interrupt after synthesized completion is a no-op", async () => {
    let kills = 0;
    const sandbox = withProviderOutputFiles({
      name: "opencode-completed-then-interrupted",
      workspaceRoot: "/vercel/sandbox",
      isPersistent: false,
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
      async runCommandDetached(): Promise<DetachedCommand> {
        return {
          cmdId: "completed-then-interrupted-opencode",
          async *logs() {
            yield {
              stream: "stdout",
              data: `${JSON.stringify({ type: "text", text: "done" })}\n`,
            };
          },
          async wait() {
            return { exitCode: 0 };
          },
          async kill() {
            kills++;
          },
        };
      },
      async stop() {},
      async destroy() {},
      async extendTimeout() {},
      getActiveCpuUsageMs() {
        return null;
      },
    } satisfies SandboxHandle);
    const run = new OpenCodeProvider({ command: "opencode-test", env: {} }).run(
      runOpts({
        cwd: SANDBOX_PROJECT_ROOT,
        sandbox,
        sandboxProxyToken: "sbx-test",
        sandboxProxyTokens: {
          llmOpenai: "sbx-openai",
          llmAnthropic: "sbx-anthropic",
          llmCursor: "sbx-cursor",
          llmOpenrouter: "sbx-openrouter",
          openrouterImage: "sbx-image",
          templatesRag: "sbx-templates",
          videoStudio: "sbx-video",
          appRuntime: "sbx-app",
        },
        chatContextRoot: SANDBOX_CHAT_CONTEXT_ROOT,
        filesystemPolicy: filesystemPolicy(SANDBOX_PROJECT_ROOT, SANDBOX_CHAT_CONTEXT_ROOT, SANDBOX_TEMPORARY_ROOT),
      }),
    );
    const events: NormalizedEvent[] = [];

    for await (const event of run.events) {
      events.push(event);
      if (event.type === "session.completed") await run.interrupt();
    }

    expect(kills).toBe(0);
    expect(events.some((event) => event.type === "session.completed")).toBe(true);
    expect(events.some((event) => event.type === "session.error")).toBe(false);
  });

  /**
   * The pinned CLI emits no terminal record in `run --format json` (a real
   * capture yields only step_start/text/step_finish), so `sawTerminal` is false
   * on EVERY host turn — healthy or not. That made the synthesized completion
   * unconditional, and a turn that streamed nothing was reported to the user as
   * "Finished" with an empty transcript. Only the "produced nothing" half is
   * corrected; the healthy path above still completes.
   */
  test("host lane reports a clean exit that produced nothing as a recoverable failure", async () => {
    const originalSpawn = Bun.spawn;
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = (() =>
      fakeSpawn([], 0, "skill tool: connection refused")) as unknown as typeof Bun.spawn;
    try {
      const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
      const events = await collect(provider.run(runOpts()).events);

      // The unconditional `session.started` this lane announces before the CLI
      // has written a byte must NOT count as the turn having produced anything.
      expect(events.map((event) => event.type)).toEqual(["session.started", "session.error"]);
      expect(events.at(-1)).toMatchObject({
        type: "session.error",
        message: OPENCODE_EMPTY_TURN_MESSAGE,
        recoverable: true,
      });
      expect(events.some((event) => event.type === "session.completed")).toBe(false);
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  });

  /**
   * Review finding: `producedOutput` originally counted EVERY mapped event, so a
   * stream carrying only lifecycle or accounting records still synthesized a
   * completion — the same empty-transcript success, one layer along. A session id
   * is an announcement and `usage.delta` is token bookkeeping; neither is
   * something the user received.
   */
  test("host lane does not treat a session-id-only stream as a delivered result", async () => {
    const originalSpawn = Bun.spawn;
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = (() =>
      fakeSpawn(['{"type":"session.start","id":"s1"}\n'])) as unknown as typeof Bun.spawn;
    try {
      const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
      const events = await collect(provider.run(runOpts()).events);
      expect(events.at(-1)).toMatchObject({ type: "session.error", message: OPENCODE_EMPTY_TURN_MESSAGE });
      expect(events.some((event) => event.type === "session.completed")).toBe(false);
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  });

  test("host lane does not treat a usage-only step_finish as a delivered result", async () => {
    const originalSpawn = Bun.spawn;
    const usageOnly = `${JSON.stringify({ type: "step_finish", part: { type: "step-finish", tokens: { input: 5, output: 1 } } })}\n`;
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = (() =>
      fakeSpawn([usageOnly])) as unknown as typeof Bun.spawn;
    try {
      const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
      const events = await collect(provider.run(runOpts()).events);
      // The usage delta is still reported — it is real accounting — but it is not
      // evidence the user got an answer.
      expect(events.map((event) => event.type)).toEqual([
        "session.started",
        "usage.delta",
        "context.observed",
        "session.error",
      ]);
      expect(events.at(-1)).toMatchObject({ type: "session.error", message: OPENCODE_EMPTY_TURN_MESSAGE });
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  });

  test("adds the OpenRouter reasoning model declaration to host run env", async () => {
    const originalSpawn = Bun.spawn;
    let capturedEnv: Record<string, string> | undefined;
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = ((...args: Parameters<typeof Bun.spawn>) => {
      const options = args[1];
      capturedEnv = (options as { env?: Record<string, string> } | undefined)?.env;
      return fakeSpawn(['{"type":"text","text":"ok"}\n']);
    }) as unknown as typeof Bun.spawn;
    try {
      const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
      const events = await collect(provider.run(runOpts({ reasoningEffort: "high" })).events);
      expect(events.map((event) => event.type)).toEqual(["session.started", "message", "session.completed"]);
      const config = JSON.parse(capturedEnv?.OPENCODE_CONFIG_CONTENT ?? "{}");
      expect(config.provider.openrouter.models["z-ai/glm-5.3"]).toMatchObject({
        reasoning: true,
        options: { reasoning: { effort: "high" } },
      });
      expect(validateSandboxTokenWithScope(capturedEnv?.OPENROUTER_API_KEY ?? "", "llm.openrouter")).toBeNull();
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  });

  test("declares Kimi K3 with max reasoning in the host run env", async () => {
    const originalSpawn = Bun.spawn;
    let capturedEnv: Record<string, string> | undefined;
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = ((...args: Parameters<typeof Bun.spawn>) => {
      const options = args[1];
      capturedEnv = (options as { env?: Record<string, string> } | undefined)?.env;
      return fakeSpawn(['{"type":"text","text":"ok"}\n']);
    }) as unknown as typeof Bun.spawn;
    try {
      const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
      const events = await collect(
        provider.run(runOpts({ model: "moonshotai/kimi-k3", reasoningEffort: "low" })).events,
      );
      expect(events[0]).toMatchObject({ type: "session.started", model: "moonshotai/kimi-k3" });
      expect(events.at(-1)).toMatchObject({ type: "session.completed", model: "moonshotai/kimi-k3" });
      const config = JSON.parse(capturedEnv?.OPENCODE_CONFIG_CONTENT ?? "{}");
      expect(config.provider.openrouter.models["moonshotai/kimi-k3"]).toMatchObject({
        reasoning: true,
        options: { reasoning: { effort: "max" } },
      });
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  });

  test("skips a malformed JSON line instead of aborting the turn", async () => {
    const originalSpawn = Bun.spawn;
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = (() =>
      fakeSpawn(['{not valid json\n{"type":"text","text":"ok"}\n'])) as unknown as typeof Bun.spawn;
    try {
      const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
      const events = await collect(provider.run(runOpts()).events);
      expect(events.map((event) => event.type)).toEqual(["session.started", "message", "session.completed"]);
      expect(events[1]).toMatchObject({ text: "ok" });
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  });

  test("throws when the CLI exits non-zero", async () => {
    const originalSpawn = Bun.spawn;
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = (() =>
      fakeSpawn([], 1, "boom")) as unknown as typeof Bun.spawn;
    try {
      const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
      await expect(collect(provider.run(runOpts()).events)).rejects.toThrow("opencode CLI exited 1: boom");
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  });

  test("never spawns on the host when a sandbox runtime is present but unbrokerable", async () => {
    // A sandbox handle with no per-sandbox token has no isolated path to
    // OpenRouter — the turn must fail closed, not fall back to a host spawn.
    const originalSpawn = Bun.spawn;
    let spawnCalled = false;
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = (() => {
      spawnCalled = true;
      return fakeSpawn([]);
    }) as unknown as typeof Bun.spawn;
    try {
      const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
      const sandbox = {} as NonNullable<ProviderRunOpts["sandbox"]>;
      const events = await collect(provider.run(runOpts({ sandbox })).events);
      expect(events.map((event) => event.type)).toEqual(["session.started", "session.error"]);
      expect(events.at(-1)).toMatchObject({ type: "session.error", recoverable: false });
      expect((events.at(-1) as { message: string }).message).toContain("model broker");
      expect(spawnCalled).toBe(false);
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  });

  test("announces the session id learned from part events so the loop can persist it", async () => {
    const originalSpawn = Bun.spawn;
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = (() =>
      fakeSpawn([
        '{"type":"step_start","sessionID":"ses_new1","part":{"type":"step-start"}}\n',
        '{"type":"text","sessionID":"ses_new1","part":{"type":"text","text":"Hi"}}\n',
      ])) as unknown as typeof Bun.spawn;
    try {
      const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
      const events = await collect(provider.run(runOpts()).events);
      const started = events.filter((event) => event.type === "session.started");
      // One synthetic (null id) + ONE captured announcement — not one per part.
      expect(started.length).toBe(2);
      expect(started.at(-1)).toMatchObject({ providerSessionId: "ses_new1" });
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  });

  test("does not re-announce a session id that matches the resumed one", async () => {
    const originalSpawn = Bun.spawn;
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = (() =>
      fakeSpawn([
        '{"type":"text","sessionID":"ses_resumed","part":{"type":"text","text":"Hi"}}\n',
      ])) as unknown as typeof Bun.spawn;
    try {
      const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
      const events = await collect(provider.run(runOpts({ providerSessionId: "ses_resumed" })).events);
      const started = events.filter((event) => event.type === "session.started");
      expect(started.length).toBe(1);
      expect(started[0]).toMatchObject({ providerSessionId: "ses_resumed" });
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  });

  /**
   * Review finding. The stopper fails closed when a child outlives SIGKILL, but
   * both host call sites used to swallow that rejection — so a Stop settled as a
   * clean interruption and the next turn was free to spawn a SECOND opencode
   * into the same cwd, which is the exact invariant this lane fences.
   *
   * `loop.ts` settles an aborted turn as an interruption UNLESS the error is a
   * `PrivateFsOperationIndeterminateError`, so the type is what makes it close.
   */
  function deafChild(signals: Array<NodeJS.Signals | number | undefined>) {
    const proc = fakeSpawn(['{"type":"step-finish","reason":"tool"}\n{"type":"step-finish","reason":"tool"}\n']);
    // Never exits, whatever it is sent.
    proc.exited = new Promise<number>(() => {});
    proc.kill = ((signal?: NodeJS.Signals | number) => {
      signals.push(signal);
    }) as typeof proc.kill;
    return proc;
  }

  test("interrupt() does not report a clean Stop when the child outlives SIGKILL", async () => {
    const originalSpawn = Bun.spawn;
    const signals: Array<NodeJS.Signals | number | undefined> = [];
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = (() => deafChild(signals)) as unknown as typeof Bun.spawn;
    try {
      const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
      const run = provider.run(runOpts());
      const iterator = run.events[Symbol.asyncIterator]();
      await iterator.next();

      // Parity with cursor's host lane, which awaits its stopper unguarded.
      await expect(run.interrupt()).rejects.toThrow("OpenCode host child exit was not acknowledged after SIGKILL");
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
      // Abandoning the generator now REJECTS — the fence in its finally fires.
      // That is the defect-5 behaviour, covered on its own below; here it just
      // must not surface as an unhandled rejection.
      await iterator.return?.(undefined).catch(() => undefined);
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  }, 30_000);

  /**
   * The case the first fix could not reach. Confirmation used to sit after a
   * stdout read or EOF, and a child that survives SIGKILL and then goes SILENT
   * produces neither — `reader.read()` stays pending forever, so the fence was
   * unreachable exactly when it mattered and the Stop still looked clean.
   *
   * The stream below stays OPEN after its one line: no more data, no EOF.
   */
  test("a silent child that survives SIGKILL fails the turn closed instead of stranding it", async () => {
    const originalSpawn = Bun.spawn;
    const signals: Array<NodeJS.Signals | number | undefined> = [];
    const abort = new AbortController();
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = (() => {
      const proc = fakeSpawn([]);
      proc.stdout = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"type":"text","text":"hi"}\n'));
          // deliberately never closed
        },
        // Hostile cleanup on purpose. When the fence wins the race the losing
        // read is still outstanding, so the generator has to settle it before
        // releasing the lock — and anything thrown while doing so would REPLACE
        // the typed indeterminate error with a TypeError, which `loop.ts` does
        // not fence on. The assertion below is what proves cleanup cannot
        // clobber the disposition.
        cancel() {
          throw new TypeError("stdout refused cancellation");
        },
      });
      proc.exited = new Promise<number>(() => {});
      proc.kill = ((signal?: NodeJS.Signals | number) => {
        signals.push(signal);
      }) as typeof proc.kill;
      return proc;
    }) as unknown as typeof Bun.spawn;
    try {
      const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
      const iterator = provider.run(runOpts({ abortSignal: abort.signal })).events[Symbol.asyncIterator]();
      // Drain both buffered events, then leave a next() PENDING so the generator
      // is genuinely parked inside `reader.read()` when the abort lands.
      //
      // Awaiting a next() before aborting would park it at the yield inside
      // mapLine instead, and resuming would reach an ordinary abort-return —
      // passing without the fence and proving nothing. That is precisely how an
      // earlier version of this test passed for the wrong reason.
      await iterator.next();
      await iterator.next();
      const pending = iterator.next();
      await Bun.sleep(50);

      abort.abort();

      let caught: unknown;
      try {
        await pending;
      } catch (error) {
        caught = error;
      }

      // Typed, because `loop.ts` only refuses to settle an aborted turn as a
      // clean interruption for this exact error type.
      expect((caught as Error | undefined)?.name).toBe("PrivateFsOperationIndeterminateError");
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  }, 30_000);

  /**
   * Sibling of the hostile-cancel case. `cancel()` is a stream call, so a source
   * that never settles it would hang cleanup forever — the same unbounded-await
   * failure class this lane exists to remove. The cancel is bounded, so the
   * turn still reaches its typed indeterminate disposition.
   */
  test("a stdout source that never acknowledges cancellation cannot hang cleanup", async () => {
    const originalSpawn = Bun.spawn;
    const abort = new AbortController();
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = (() => {
      const proc = fakeSpawn([]);
      proc.stdout = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"type":"text","text":"hi"}\n'));
        },
        cancel() {
          return new Promise<void>(() => {});
        },
      });
      proc.exited = new Promise<number>(() => {});
      proc.kill = (() => {}) as typeof proc.kill;
      return proc;
    }) as unknown as typeof Bun.spawn;
    try {
      const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
      const iterator = provider.run(runOpts({ abortSignal: abort.signal })).events[Symbol.asyncIterator]();
      await iterator.next();
      await iterator.next();
      const pending = iterator.next();
      await Bun.sleep(50);

      abort.abort();

      let caught: unknown;
      try {
        await pending;
      } catch (error) {
        caught = error;
      }

      expect((caught as Error | undefined)?.name).toBe("PrivateFsOperationIndeterminateError");
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  }, 30_000);

  /**
   * Adversarial-audit finding. `loop.ts` does not drain this generator on a
   * Stop — it `break`s out of its `for await` (`:1396`, `:1488`), which calls
   * `.return()` while we are parked at a yield. Every confirmation inside the
   * body is skipped, the generator completes with no error, and the turn
   * settles as a clean interruption while the child may still be writing.
   */
  test("abandoning the generator still fences a child that outlived SIGKILL", async () => {
    const originalSpawn = Bun.spawn;
    const signals: Array<NodeJS.Signals | number | undefined> = [];
    const abort = new AbortController();
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = (() => {
      const proc = fakeSpawn([]);
      proc.stdout = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"type":"text","text":"hi"}\n'));
        },
      });
      proc.exited = new Promise<number>(() => {});
      proc.kill = ((signal?: NodeJS.Signals | number) => {
        signals.push(signal);
      }) as typeof proc.kill;
      return proc;
    }) as unknown as typeof Bun.spawn;
    try {
      const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
      const iterator = provider.run(runOpts({ abortSignal: abort.signal })).events[Symbol.asyncIterator]();
      await iterator.next();

      abort.abort();

      // Exactly what `for await ... break` does: abandon, do not drain.
      let caught: unknown;
      try {
        await iterator.return?.(undefined);
      } catch (error) {
        caught = error;
      }

      expect((caught as Error | undefined)?.name).toBe("PrivateFsOperationIndeterminateError");
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  }, 30_000);

  /**
   * Adversarial-audit finding. After stdout EOF the only remaining parks were
   * bare `await proc.exited` / `await stderr`. A child that closes stdout and
   * then hangs never resolves them, so a Stop rejected into a void and the turn
   * sat until the loop's idle watchdog fired with a generic no-progress error.
   */
  test("a child that closes stdout and then hangs still reaches the indeterminate disposition", async () => {
    const originalSpawn = Bun.spawn;
    const abort = new AbortController();
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = (() => {
      // stdout CLOSES normally, so the read loop reaches EOF and parks on exit.
      const proc = fakeSpawn(['{"type":"text","text":"hi"}\n']);
      proc.exited = new Promise<number>(() => {});
      proc.kill = (() => {}) as typeof proc.kill;
      return proc;
    }) as unknown as typeof Bun.spawn;
    try {
      const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
      const iterator = provider.run(runOpts({ abortSignal: abort.signal })).events[Symbol.asyncIterator]();
      await iterator.next();
      await iterator.next();
      const pending = iterator.next();
      await Bun.sleep(50);

      abort.abort();

      let caught: unknown;
      try {
        await pending;
      } catch (error) {
        caught = error;
      }

      expect((caught as Error | undefined)?.name).toBe("PrivateFsOperationIndeterminateError");
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  }, 30_000);

  test("folds requested MCP servers into the spawn env as OPENCODE_CONFIG_CONTENT", async () => {
    const originalSpawn = Bun.spawn;
    let spawnedEnv: Record<string, string> | undefined;
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = ((
      _command: string[],
      options?: { env?: Record<string, string> },
    ) => {
      spawnedEnv = options?.env;
      return fakeSpawn(['{"type":"text","text":"ok"}\n']);
    }) as unknown as typeof Bun.spawn;
    try {
      const provider = new OpenCodeProvider({ command: "opencode-test", env: {} });
      await collect(
        provider.run(
          runOpts({
            mcpServers: {
              imagegen: { type: "stdio", command: "bun", args: ["run", "/w/imagegen.ts"] },
            } as ProviderRunOpts["mcpServers"],
          }),
        ).events,
      );
      const config = JSON.parse(spawnedEnv?.OPENCODE_CONFIG_CONTENT ?? "{}");
      expect(config.mcp.imagegen).toMatchObject({
        type: "local",
        command: ["bun", "run", "/w/imagegen.ts"],
        enabled: true,
        environment: {
          OPENROUTER_BASE_URL: expect.stringContaining("/proxy/openrouter/api/v1"),
          OPENROUTER_API_KEY: expect.stringMatching(/^sbx_/),
        },
      });
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  });
});
