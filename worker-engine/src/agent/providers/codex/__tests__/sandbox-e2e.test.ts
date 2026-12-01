import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { DetachedCommand, SandboxHandle } from "../../../../sandbox/backend.ts";
import { providerOutputTestPolicy, withProviderOutputFiles } from "../../__tests__/provider-output-fixture.ts";
import type { ProviderRunOpts } from "../../provider.ts";
import { CodexProvider, isCodexResumeNotFound, setSandboxDiagnosticLoggerForTest } from "../adapter.ts";
import { personalCodexHomeLinksCommand } from "../personal-sessions.ts";

const PROXY_BASE = "https://studio.example.com";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ROOT = `/vercel/sandbox/artifacts/projects/${PROJECT_ID}`;
const CHAT_CONTEXT_ROOT = `/vercel/sandbox/artifacts/.somic-chat-contexts/${PROJECT_ID}/chat-a`;
/** A legacy task directory: its filesystem policy names it by UUID. */
const TASK_ROOT = "/vercel/sandbox/artifacts/44444444-4444-4444-8444-444444444444";
const TASK_POLICY = providerOutputTestPolicy(TASK_ROOT);

let savedProxyBase: string | undefined;
beforeAll(() => {
  savedProxyBase = process.env.SANDBOX_PROXY_PUBLIC_BASE_URL;
  process.env.SANDBOX_PROXY_PUBLIC_BASE_URL = PROXY_BASE;
});
afterAll(() => {
  if (savedProxyBase === undefined) delete process.env.SANDBOX_PROXY_PUBLIC_BASE_URL;
  else process.env.SANDBOX_PROXY_PUBLIC_BASE_URL = savedProxyBase;
});

type LastDetachedArgs = {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  filesystemPolicy?: ProviderRunOpts["filesystemPolicy"];
} | null;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/** Minimal fake sandbox that records calls — used for structure tests below. */
function makeFakeSandbox(workspaceRoot: string): SandboxHandle & { lastDetachedArgs: LastDetachedArgs } {
  const state = { lastDetachedArgs: null as LastDetachedArgs };
  const handle: SandboxHandle & { lastDetachedArgs: LastDetachedArgs } = {
    name: "fake-sandbox",
    workspaceRoot,
    isPersistent: false,
    get lastDetachedArgs() {
      return state.lastDetachedArgs;
    },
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
      cmd: string,
      args: string[],
      opts: {
        cwd?: string;
        env?: Record<string, string>;
        filesystemPolicy?: ProviderRunOpts["filesystemPolicy"];
      } = {},
    ): Promise<DetachedCommand> {
      state.lastDetachedArgs = {
        cmd,
        args,
        env: opts.env ?? {},
        cwd: opts.cwd,
        filesystemPolicy: opts.filesystemPolicy,
      };
      // Return a detached command that immediately yields a session.started
      // JSON line then exits 0 — enough for the adapter to consume without error.
      const sessionLine = `${JSON.stringify({ type: "session.started" })}\n`;
      return {
        cmdId: "fake-cmd-id",
        async *logs() {
          yield { stream: "stdout" as const, data: sessionLine };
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
  };
  // Tests replace runCommandDetached after this; the fixture reads it per call.
  return withProviderOutputFiles(handle);
}

describe("codex sandbox adapter — unit (no live env needed)", () => {
  test("interrupt kills a silent detached CLI and resolves only after process exit", async () => {
    const spawned = deferred<void>();
    const logsReleased = deferred<void>();
    const exited = deferred<{ exitCode: number }>();
    const termSent = deferred<void>();
    const killSignals: Array<"SIGTERM" | "SIGKILL"> = [];
    const sandbox = makeFakeSandbox("/vercel/sandbox");
    sandbox.runCommandDetached = async (): Promise<DetachedCommand> => {
      spawned.resolve();
      return {
        cmdId: "silent-codex",
        async *logs() {
          await logsReleased.promise;
          for (const chunk of [] as Array<{ stream: "stdout" | "stderr"; data: string }>) yield chunk;
        },
        wait() {
          return exited.promise;
        },
        async kill(signal = "SIGTERM") {
          killSignals.push(signal);
          if (signal === "SIGTERM") termSent.resolve();
          logsReleased.resolve();
        },
      };
    };

    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    const run = provider.run({
      cwd: TASK_ROOT,
      filesystemPolicy: TASK_POLICY,
      prompt: "silent",
      providerSessionId: null,
      abortSignal: new AbortController().signal,
      sandbox,
      sandboxProxyToken: "test-token-abc",
    });
    const collecting = (async () => {
      for await (const _event of run.events) {
        // consume
      }
    })();
    await spawned.promise;

    let interruptResolved = false;
    const interrupting = Promise.all([run.interrupt(), run.interrupt()]).then(() => {
      interruptResolved = true;
    });
    await termSent.promise;
    await Promise.resolve();

    expect(killSignals).toEqual(["SIGTERM"]);
    expect(interruptResolved).toBe(false);

    exited.resolve({ exitCode: 143 });
    await interrupting;
    await collecting;
    expect(interruptResolved).toBe(true);
  });

  test("sandbox spawn gives Codex stdin EOF without interpolating argv", async () => {
    const { CodexProvider } = await import("../adapter.ts");
    const sandbox = makeFakeSandbox("/vercel/sandbox");
    const prompt = 'echo "$HOME"; touch /tmp/must-not-run';

    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    const filesystemPolicy: NonNullable<ProviderRunOpts["filesystemPolicy"]> = {
      version: 1,
      kind: "agent_project_and_context_v1",
      projectRoot: PROJECT_ROOT,
      contextRoot: CHAT_CONTEXT_ROOT,
      temporaryRoot: "/vercel/sandbox/artifacts/.somic-agent-turns/33333333-3333-4333-8333-333333333333",
      runtimeReadExecuteRoots: ["/usr"],
      authReadRoots: [],
    };
    const result = provider.run({
      cwd: PROJECT_ROOT,
      chatContextRoot: CHAT_CONTEXT_ROOT,
      prompt,
      providerSessionId: null,
      abortSignal: new AbortController().signal,
      sandbox,
      sandboxProxyToken: "test-token-abc",
      filesystemPolicy,
    });

    // Drain the event stream
    for await (const _event of result.events) {
      // consume
    }

    expect(sandbox.lastDetachedArgs).not.toBeNull();
    expect(sandbox.lastDetachedArgs?.cmd).toBe("sh");
    const [flag, script, argv0, command] = sandbox.lastDetachedArgs?.args ?? [];
    expect(flag).toBe("-c");
    // The fixed wrapper sends output to the turn's files, then closes stdin.
    expect(script).toEndWith('\nexec "$@" </dev/null');
    expect(script).not.toContain(prompt);
    expect(argv0).toBe("codex-stdin-closed");
    expect(command).toBe("codex");
    expect(sandbox.lastDetachedArgs?.args.at(-1)).toBe(prompt);
    expect(sandbox.lastDetachedArgs?.env.OPENAI_BASE_URL).toContain("/proxy/openai");
    expect(sandbox.lastDetachedArgs?.env.SOMIC_PROXY_TOKEN).toBe("test-token-abc");
    expect(sandbox.lastDetachedArgs?.filesystemPolicy).toBe(filesystemPolicy);
    expect(sandbox.lastDetachedArgs?.env).toMatchObject({
      HOME: filesystemPolicy.temporaryRoot,
      TMP: filesystemPolicy.temporaryRoot,
      TMPDIR: filesystemPolicy.temporaryRoot,
      TEMP: filesystemPolicy.temporaryRoot,
    });
  });

  // Regression for #2208 and prod 2026-10-30: an agent-written script that calls
  // Playwright directly must find the baked browser. On a Vercel VM the chat
  // launcher gives every chat command its seeded browser folder
  // (SANDBOX_AGENT_PLAYWRIGHT_BROWSERS_PATH); a provider value would override
  // it, so the provider env leaves the variable out.
  test("leaves the Playwright browser folder to the Vercel chat launcher", async () => {
    const sandbox = makeFakeSandbox("/vercel/sandbox");
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    const result = provider.run({
      cwd: PROJECT_ROOT,
      chatContextRoot: CHAT_CONTEXT_ROOT,
      filesystemPolicy: providerOutputTestPolicy(PROJECT_ROOT, CHAT_CONTEXT_ROOT),
      prompt: "review",
      providerSessionId: null,
      abortSignal: new AbortController().signal,
      sandbox,
      sandboxProxyToken: "test-token-abc",
    });
    for await (const _event of result.events) {
      // drain
    }

    expect(sandbox.lastDetachedArgs?.env.PLAYWRIGHT_BROWSERS_PATH).toBeUndefined();
  });

  test("keeps sandbox cwd at the project root while using a chat-scoped CODEX_HOME", async () => {
    const sandbox = makeFakeSandbox("/vercel/sandbox");
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    const result = provider.run({
      cwd: PROJECT_ROOT,
      chatContextRoot: CHAT_CONTEXT_ROOT,
      filesystemPolicy: providerOutputTestPolicy(PROJECT_ROOT, CHAT_CONTEXT_ROOT),
      prompt: "review",
      providerSessionId: null,
      abortSignal: new AbortController().signal,
      sandbox,
      sandboxProxyToken: "test-token-abc",
    });
    for await (const _event of result.events) {
      // drain
    }

    expect(sandbox.lastDetachedArgs?.env.CODEX_HOME).toBe(`../../.somic-chat-contexts/${PROJECT_ID}/chat-a/.codex`);
    expect(sandbox.lastDetachedArgs?.args).not.toContain("--cd");
    expect(sandbox.lastDetachedArgs?.cwd).toBe(PROJECT_ROOT);
  });

  test("keeps legacy task sandbox Codex state outside the per-turn temporary root", async () => {
    const sandbox = makeFakeSandbox("/vercel/sandbox");
    const taskRoot = `/vercel/sandbox/artifacts/${PROJECT_ID}`;
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" });
    const result = provider.run({
      cwd: taskRoot,
      filesystemPolicy: providerOutputTestPolicy(taskRoot),
      prompt: "review",
      providerSessionId: null,
      abortSignal: new AbortController().signal,
      sandbox,
      sandboxProxyToken: "test-token-abc",
    });
    for await (const _event of result.events) {
      // drain
    }

    expect(sandbox.lastDetachedArgs?.env.CODEX_HOME).toBe(".somic-provider-state/codex");
    expect(sandbox.lastDetachedArgs?.env.CODEX_HOME).not.toContain(".somic-agent-turns");
    expect(sandbox.lastDetachedArgs?.cwd).toBe(taskRoot);
  });

  test("serializes only the scoped Browser broker entry for sandboxed Codex", async () => {
    const sandbox = makeFakeSandbox("/vercel/sandbox");
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    const result = provider.run({
      cwd: TASK_ROOT,
      filesystemPolicy: TASK_POLICY,
      prompt: "browse",
      providerSessionId: null,
      abortSignal: new AbortController().signal,
      sandbox,
      sandboxProxyToken: "sbx_general",
      sandboxProxyTokens: {
        browser: "sbx_browser",
        llmOpenai: "sbx_general",
        llmAnthropic: "sbx_general",
        llmCursor: "sbx_general",
        llmOpenrouter: "sbx_openrouter_llm",
        openrouterImage: "sbx_openrouter_image",
        templatesRag: "sbx_general",
        videoStudio: "sbx_general",
        appRuntime: "sbx_general",
      },
      mcpServers: {
        browser: {
          type: "stdio",
          command: "/host/must-not-run",
          args: ["run", "src/tools/mcp-browser.ts"],
          env: { DATABASE_URL: "postgresql://must-not-leak" },
        },
      },
    });
    for await (const _event of result.events) {
      // drain
    }

    const args = sandbox.lastDetachedArgs?.args ?? [];
    expect(args).toContain('mcp_servers.browser.command="bun"');
    expect(args).toContain('mcp_servers.browser.args=["/opt/somic-mcp/mcp-browser.js"]');
    expect(args).toContain('mcp_servers.browser.env.BROWSE_BROKER_TOKEN="sbx_browser"');
    expect(args.some((arg) => arg.includes("DATABASE_URL") || arg.includes("sbx_general"))).toBe(false);
  });

  test("codexCliArgs emits --cd only when a cwd is given (local CLI keeps it)", async () => {
    const { codexCliArgs } = await import("../tool-config.ts");
    const args = codexCliArgs({
      cwd: "/app/worker-engine/artifacts/run-1",
      prompt: "hi",
    });
    const cdIdx = args.indexOf("--cd");
    expect(cdIdx).toBeGreaterThanOrEqual(0);
    expect(args[cdIdx + 1]).toBe("/app/worker-engine/artifacts/run-1");
  });

  test("codexCliArgs omits --cd without a cwd — sandboxed runs ride on the spawn cwd", async () => {
    // Argv crosses the runner boundary untranslated: a host path in `--cd`
    // makes codex chdir to a directory that does not exist on a DigitalOcean
    // droplet (runner-daemon confined() translates the spawn cwd, not argv),
    // failing the turn with exit 1 "No such file or directory (os error 2)".
    const { codexCliArgs } = await import("../tool-config.ts");
    const args = codexCliArgs({ prompt: "hi" });
    expect(args).not.toContain("--cd");
    expect(args[0]).toBe("--sandbox");
  });

  test("sandboxed codex spawn carries no --cd argv and sets the spawn cwd", async () => {
    const LEGACY_RUN_ROOT = "/app/worker-engine/artifacts/55555555-5555-4555-8555-555555555555";
    const sandbox = makeFakeSandbox("/workspace");
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    const run = provider.run({
      prompt: "hi",
      cwd: LEGACY_RUN_ROOT,
      filesystemPolicy: providerOutputTestPolicy(LEGACY_RUN_ROOT),
      providerSessionId: null,
      sandbox,
      sandboxProxyToken: "test-token-abc",
      abortSignal: new AbortController().signal,
    });
    for await (const _event of run.events) {
      // exhaust
    }
    expect(sandbox.lastDetachedArgs?.args).not.toContain("--cd");
  });

  test("codexCliArgs configures the HTTP proxy model provider when openaiBaseUrl is set", async () => {
    const { codexCliArgs, CODEX_SANDBOX_PROVIDER_ID } = await import("../tool-config.ts");
    const args = codexCliArgs({
      cwd: "/vercel/sandbox",
      prompt: "hi",
      openaiBaseUrl: "https://worker.example.com/proxy/openai",
      runtimeSessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    });
    const p = CODEX_SANDBOX_PROVIDER_ID;
    expect(args).toContain(`model_provider="${p}"`);
    expect(args).toContain(`model_providers.${p}.base_url="https://worker.example.com/proxy/openai/v1"`);
    // wire_api MUST be "responses" ("chat" hard-errors in codex >=0.142) and
    // supports_websockets is intentionally omitted so codex uses plain HTTP.
    expect(args).toContain(`model_providers.${p}.wire_api="responses"`);
    expect(args).toContain(`model_providers.${p}.env_key="OPENAI_API_KEY"`);
    expect(args).toContain(
      `model_providers.${p}.http_headers.x-somic-runtime-session-id="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"`,
    );
    // The plain openai_base_url override (built-in provider → WebSocket) must be gone.
    expect(args.some((a) => a.startsWith("openai_base_url="))).toBe(false);
  });

  test("codexCliArgs omits the proxy model provider when openaiBaseUrl is absent", async () => {
    const { codexCliArgs, CODEX_SANDBOX_PROVIDER_ID } = await import("../tool-config.ts");
    const args = codexCliArgs({ cwd: "/tmp/work", prompt: "hi" });
    expect(args.some((a) => a.includes(`model_provider="${CODEX_SANDBOX_PROVIDER_ID}"`))).toBe(false);
  });
});

const RESUME_NOT_FOUND_LINE =
  "Error: thread/resume: thread/resume failed: no rollout found for thread id 00000000-0000-0000-0000-000000000000 (code -32600)\n";

function makeScriptedCodexSandbox(
  scripts: Array<{
    data: string;
    stderr?: string;
    stderrChunks?: string[];
    exitCode: number;
    /** Aborts right after this attempt's stderr is emitted (no further chunk), to
     *  exercise the "turn cancelled mid-stderr" race without a re-checked chunk. */
    abortAfter?: AbortController;
  }>,
) {
  const calls: string[][] = [];
  let i = 0;
  const handle: SandboxHandle = {
    name: "fake",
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
    async runCommandDetached(_cmd: string, args: string[]): Promise<DetachedCommand> {
      const script = scripts[Math.min(i, scripts.length - 1)] ?? scripts[scripts.length - 1];
      if (!script) throw new Error("scripted sandbox requires at least one script");
      i++;
      calls.push(args);
      return {
        cmdId: `c${i}`,
        async *logs() {
          if (script.data) yield { stream: "stdout" as const, data: script.data };
          if (script.stderr) yield { stream: "stderr" as const, data: script.stderr };
          // Emit stderr as multiple chunks to exercise marker-straddles-chunk detection.
          for (const c of script.stderrChunks ?? []) yield { stream: "stderr" as const, data: c };
          // Cancel AFTER the last stderr chunk with no further chunk to yield, so the
          // adapter's per-chunk abort check never re-fires before wait() — the exact
          // race where an unguarded retry would wrongly spawn a second command.
          script.abortAfter?.abort();
        },
        async wait() {
          return { exitCode: script.exitCode };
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
  };
  return { handle: withProviderOutputFiles(handle), calls };
}

describe("codex sandbox adapter — non-fatal ErrorItem (unit)", () => {
  test("continues from a completed ErrorItem through message and turn completion", async () => {
    const data = [
      { type: "thread.started", thread_id: "thread-gpt-5-6" },
      {
        type: "item.completed",
        item: {
          type: "error",
          message: "Model metadata for `gpt-5.6-sol` not found. Defaulting to fallback metadata.",
        },
      },
      { type: "item.completed", item: { type: "agent_message", text: "I can help." } },
      { type: "turn.completed", usage: { input_tokens: 20, cached_input_tokens: 5, output_tokens: 4 } },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
    const { handle } = makeScriptedCodexSandbox([{ data: `${data}\n`, exitCode: 0 }]);
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    const run = provider.run({
      cwd: TASK_ROOT,
      filesystemPolicy: TASK_POLICY,
      prompt: "Which model are you?",
      providerSessionId: null,
      model: "gpt-5.6-sol",
      abortSignal: new AbortController().signal,
      sandbox: handle,
      sandboxProxyToken: "sbx_x",
    });

    const normalized: import("../../normalized-event.ts").NormalizedEvent[] = [];
    for await (const event of run.events) normalized.push(event);

    expect(normalized.map((event) => event.type)).toEqual([
      "session.started",
      "provider.notice",
      "message",
      "session.completed",
    ]);
    expect(normalized).not.toContainEqual(expect.objectContaining({ type: "session.error" }));
    expect(normalized[1]).toMatchObject({ type: "provider.notice", provider: "codex", model: "gpt-5.6-sol" });
    expect(normalized.at(-1)).toMatchObject({ type: "session.completed", model: "gpt-5.6-sol" });
  });
});

describe("isCodexResumeNotFound", () => {
  test("matches the codex no-rollout error and nothing else", () => {
    expect(isCodexResumeNotFound(RESUME_NOT_FOUND_LINE)).toBe(true);
    expect(isCodexResumeNotFound('{"type":"item.completed"}')).toBe(false);
    expect(isCodexResumeNotFound("Error: some other failure")).toBe(false);
  });
});

describe("codex sandbox adapter — resume self-heal (unit)", () => {
  test("retries WITHOUT resume when the thread rollout is not found (error on STDERR)", async () => {
    // The REAL codex shape: resume-not-found is printed to STDERR with an EMPTY
    // stdout. The self-heal must detect it on stderr, not stdout.
    const { handle, calls } = makeScriptedCodexSandbox([
      { data: "", exitCode: 1, stderr: RESUME_NOT_FOUND_LINE },
      { data: "", exitCode: 0 },
    ]);
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    const result = provider.run({
      cwd: TASK_ROOT,
      filesystemPolicy: TASK_POLICY,
      prompt: "hi",
      resumeFallbackPrompt: "hi",
      providerSessionId: "00000000-0000-0000-0000-000000000000",
      abortSignal: new AbortController().signal,
      sandbox: handle,
      sandboxProxyToken: "sbx_x",
    });
    for await (const _ev of result.events) {
      // drain — must NOT throw on the first attempt's exit 1
    }
    expect(calls.length).toBe(2);
    expect(calls.at(0)).toContain("resume");
    expect(calls.at(1)).not.toContain("resume");
  });

  test("detects the marker even when it straddles two STDERR chunks", async () => {
    // Vercel's logs() can split a line; the marker must still be caught from the
    // bounded raw stderr tail (a per-chunk check would miss the boundary split).
    const mid = RESUME_NOT_FOUND_LINE.indexOf("found");
    const { handle, calls } = makeScriptedCodexSandbox([
      {
        data: "",
        exitCode: 1,
        stderrChunks: [RESUME_NOT_FOUND_LINE.slice(0, mid), RESUME_NOT_FOUND_LINE.slice(mid)],
      },
      { data: "", exitCode: 0 },
    ]);
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    const result = provider.run({
      cwd: TASK_ROOT,
      filesystemPolicy: TASK_POLICY,
      prompt: "hi",
      resumeFallbackPrompt: "hi",
      providerSessionId: "00000000-0000-0000-0000-000000000000",
      abortSignal: new AbortController().signal,
      sandbox: handle,
      sandboxProxyToken: "sbx_x",
    });
    for await (const _ev of result.events) {
      // drain
    }
    expect(calls.length).toBe(2);
    expect(calls.at(1)).not.toContain("resume");
  });

  test("detects the marker even when a LARGE chunk follows the split (overlap, not sliced tail)", async () => {
    // The marker straddles a boundary AND the next chunk is large (>256). A sliced
    // tail would drop the leading fragment; the overlap-join must still catch it.
    const mid = RESUME_NOT_FOUND_LINE.indexOf("found");
    const bigTrailer = `${RESUME_NOT_FOUND_LINE.slice(mid)}${"x".repeat(400)}`;
    const { handle, calls } = makeScriptedCodexSandbox([
      { data: "", exitCode: 1, stderrChunks: [RESUME_NOT_FOUND_LINE.slice(0, mid), bigTrailer] },
      { data: "", exitCode: 0 },
    ]);
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    const result = provider.run({
      cwd: TASK_ROOT,
      filesystemPolicy: TASK_POLICY,
      prompt: "hi",
      resumeFallbackPrompt: "hi",
      providerSessionId: "00000000-0000-0000-0000-000000000000",
      abortSignal: new AbortController().signal,
      sandbox: handle,
      sandboxProxyToken: "sbx_x",
    });
    for await (const _ev of result.events) {
      // drain
    }
    expect(calls.length).toBe(2);
    expect(calls.at(1)).not.toContain("resume");
  });

  test("does NOT spawn a retry when the turn is aborted mid-stderr (no quota burn)", async () => {
    const ac = new AbortController();
    const { handle, calls } = makeScriptedCodexSandbox([
      { data: "", exitCode: 1, stderr: RESUME_NOT_FOUND_LINE, abortAfter: ac },
      { data: "", exitCode: 0 },
    ]);
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    const result = provider.run({
      cwd: TASK_ROOT,
      filesystemPolicy: TASK_POLICY,
      prompt: "hi",
      providerSessionId: "00000000-0000-0000-0000-000000000000",
      abortSignal: ac.signal,
      sandbox: handle,
      sandboxProxyToken: "sbx_x",
    });
    for await (const _ev of result.events) {
      // drain — aborted turn returns without throwing
    }
    expect(calls.length).toBe(1); // the aborted turn must NOT boot a second sandbox command
  });

  test("self-heal retry uses the FULL fallback prompt on the fresh thread", async () => {
    const { handle, calls } = makeScriptedCodexSandbox([
      { data: "", exitCode: 1, stderr: RESUME_NOT_FOUND_LINE },
      { data: "", exitCode: 0 },
    ]);
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    let fallbackLoads = 0;
    const result = provider.run({
      cwd: TASK_ROOT,
      filesystemPolicy: TASK_POLICY,
      prompt: "MINIMAL_CONTINUE_PROMPT",
      loadResumeFallbackPrompt: async () => {
        fallbackLoads++;
        return "FULL_STANDALONE_PROMPT";
      },
      providerSessionId: "00000000-0000-0000-0000-000000000000",
      abortSignal: new AbortController().signal,
      sandbox: handle,
      sandboxProxyToken: "sbx_x",
    });
    for await (const _ev of result.events) {
      // drain
    }
    expect(calls.length).toBe(2);
    expect(fallbackLoads).toBe(1);
    // attempt 1 (resume) carries the minimal prompt; the fresh-thread retry carries the full one.
    expect(calls.at(0)?.join(" ")).toContain("MINIMAL_CONTINUE_PROMPT");
    expect(calls.at(1)?.join(" ")).toContain("FULL_STANDALONE_PROMPT");
    expect(calls.at(1)?.join(" ")).not.toContain("MINIMAL_CONTINUE_PROMPT");
  });

  test("a valid resume does not load the lazy fallback", async () => {
    const { handle, calls } = makeScriptedCodexSandbox([{ data: "", exitCode: 0 }]);
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    let fallbackLoads = 0;
    const result = provider.run({
      cwd: TASK_ROOT,
      filesystemPolicy: TASK_POLICY,
      prompt: "MINIMAL_CONTINUE_PROMPT",
      loadResumeFallbackPrompt: async () => {
        fallbackLoads++;
        throw new Error("must not load");
      },
      providerSessionId: "00000000-0000-0000-0000-000000000000",
      abortSignal: new AbortController().signal,
      sandbox: handle,
      sandboxProxyToken: "sbx_x",
    });
    for await (const _ev of result.events) {
      // drain
    }
    expect(calls.length).toBe(1);
    expect(fallbackLoads).toBe(0);
  });

  test("turns a zero exit without a Codex terminal event into a terminal error", async () => {
    const { handle } = makeScriptedCodexSandbox([
      {
        data: `${JSON.stringify({ type: "thread.started", thread_id: "thread-incomplete" })}\n`,
        exitCode: 0,
      },
    ]);
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" });
    const events = [];
    for await (const event of provider.run({
      cwd: TASK_ROOT,
      filesystemPolicy: TASK_POLICY,
      prompt: "hi",
      providerSessionId: null,
      abortSignal: new AbortController().signal,
      sandbox: handle,
      sandboxProxyToken: "sbx_x",
    }).events) {
      events.push(event);
    }

    expect(events).toContainEqual(expect.objectContaining({ type: "session.error", recoverable: true }));
    expect(events).not.toContainEqual(expect.objectContaining({ type: "session.completed" }));
  });

  test("does not spawn a fresh retry when lazy fallback loading rejects", async () => {
    const { handle, calls } = makeScriptedCodexSandbox([
      { data: "", exitCode: 1, stderr: RESUME_NOT_FOUND_LINE },
      { data: "", exitCode: 0 },
    ]);
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    let fallbackLoads = 0;
    const result = provider.run({
      cwd: TASK_ROOT,
      filesystemPolicy: TASK_POLICY,
      prompt: "MINIMAL_CONTINUE_PROMPT",
      loadResumeFallbackPrompt: async () => {
        fallbackLoads++;
        throw new Error("task history unavailable");
      },
      providerSessionId: "00000000-0000-0000-0000-000000000000",
      abortSignal: new AbortController().signal,
      sandbox: handle,
      sandboxProxyToken: "sbx_x",
    });
    await expect(
      (async () => {
        for await (const _ev of result.events) {
          // drain
        }
      })(),
    ).rejects.toThrow("task history unavailable");
    expect(fallbackLoads).toBe(1);
    expect(calls.length).toBe(1);
  });

  test("does NOT retry when real output streamed before a resume-shaped error (no double-run)", async () => {
    // attempt 1 emits a real JSON event (stdout) THEN the resume error (stderr) →
    // resumeNotFound is set but a real event already streamed, so it must NOT retry.
    const realEvent = `${JSON.stringify({ type: "thread.started", thread_id: "t1" })}\n`;
    const { handle, calls } = makeScriptedCodexSandbox([
      { data: realEvent, exitCode: 1, stderr: RESUME_NOT_FOUND_LINE },
    ]);
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    const result = provider.run({
      cwd: TASK_ROOT,
      filesystemPolicy: TASK_POLICY,
      prompt: "hi",
      providerSessionId: "00000000-0000-0000-0000-000000000000",
      abortSignal: new AbortController().signal,
      sandbox: handle,
      sandboxProxyToken: "sbx_x",
    });
    let threw = false;
    try {
      for await (const _ev of result.events) {
        // drain
      }
    } catch {
      threw = true; // exit 1 surfaces as a turn error — no silent re-run
    }
    expect(calls.length).toBe(1);
    expect(threw).toBe(true);
  });

  test("preserves a completed final answer when the sandbox CLI exits non-zero after completion", async () => {
    const logs: Array<{
      terminal_event: string | null;
      has_final_assistant_message: boolean;
      diagnostics: string;
      resumed: boolean;
    }> = [];
    setSandboxDiagnosticLoggerForTest((entry) => logs.push(entry));
    const data = [
      { type: "thread.started", thread_id: "thread-resumed" },
      { type: "item.completed", item: { type: "agent_message", text: "Done." } },
      { type: "turn.completed", usage: { input_tokens: 20, cached_input_tokens: 5, output_tokens: 4 } },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
    const { handle, calls } = makeScriptedCodexSandbox([{ data: `${data}\n`, exitCode: 1 }]);
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    const result = provider.run({
      cwd: TASK_ROOT,
      filesystemPolicy: TASK_POLICY,
      prompt: "Continue",
      providerSessionId: "thread-resumed",
      abortSignal: new AbortController().signal,
      sandbox: handle,
      sandboxProxyToken: "sbx_x",
    });

    try {
      const events: import("../../normalized-event.ts").NormalizedEvent[] = [];
      for await (const event of result.events) events.push(event);

      expect(events.map((event) => event.type)).toEqual(["session.started", "message", "session.completed"]);
      expect(calls).toHaveLength(1);
      expect(logs).toEqual([
        expect.objectContaining({
          terminal_event: "completed",
          has_final_assistant_message: true,
          diagnostics: "",
          resumed: true,
        }),
      ]);
    } finally {
      setSandboxDiagnosticLoggerForTest(null);
    }
  });

  test("preserves a structured terminal failure when the sandbox CLI exits non-zero", async () => {
    const logs: Array<{ terminal_event: string | null; diagnostics: string }> = [];
    setSandboxDiagnosticLoggerForTest((entry) => logs.push(entry));
    const data = [
      { type: "thread.started", thread_id: "thread-failed" },
      { type: "turn.failed", error: { message: "Codex rejected this synthetic request." } },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
    const { handle, calls } = makeScriptedCodexSandbox([
      { data: `${data}\n`, stderr: "Reading additional input from stdin...", exitCode: 1 },
    ]);
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" });
    const result = provider.run({
      cwd: TASK_ROOT,
      filesystemPolicy: TASK_POLICY,
      prompt: "Continue",
      providerSessionId: null,
      abortSignal: new AbortController().signal,
      sandbox: handle,
      sandboxProxyToken: "sbx_x",
    });

    try {
      const events: import("../../normalized-event.ts").NormalizedEvent[] = [];
      for await (const event of result.events) events.push(event);

      expect(events).toEqual([
        expect.objectContaining({ type: "session.started", providerSessionId: "thread-failed" }),
        expect.objectContaining({
          type: "session.error",
          message: "Codex rejected this synthetic request.",
          recoverable: false,
        }),
      ]);
      expect(calls).toHaveLength(1);
      expect(logs).toEqual([
        expect.objectContaining({ terminal_event: "failed", diagnostics: "Reading additional input from stdin..." }),
      ]);
    } finally {
      setSandboxDiagnosticLoggerForTest(null);
    }
  });

  test("preserves that structured failure on a personally funded turn, without logging its diagnostics", async () => {
    // A personal-subscription turn must keep the provider's own `turn.failed`
    // instead of having it replaced by a generic personal-provider exit error —
    // funding decides how an exit may be reported, never whether the terminal
    // event survives. The no-diagnostic-content invariant still holds: this
    // route never routes stderr through the sandbox diagnostic logger.
    const logs: Array<{ terminal_event: string | null; diagnostics: string }> = [];
    setSandboxDiagnosticLoggerForTest((entry) => logs.push(entry));
    const data = [
      { type: "thread.started", thread_id: "thread-personal-failed" },
      { type: "turn.failed", error: { message: "Codex rejected this synthetic request." } },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
    const { handle, calls } = makeScriptedCodexSandbox([
      { data: `${data}\n`, stderr: "personal stderr that must never be logged", exitCode: 1 },
    ]);
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" });
    const result = provider.run({
      cwd: TASK_ROOT,
      filesystemPolicy: TASK_POLICY,
      prompt: "Continue",
      providerSessionId: null,
      abortSignal: new AbortController().signal,
      sandbox: handle,
      sandboxProxyToken: "sbx_x",
      providerAuth: {
        source: "user_subscription",
        provider: "codex",
        providerEnv: { CODEX_HOME: "/vercel/sandbox/.codex-personal" },
        redactionValues: [],
      },
    });

    try {
      const events: import("../../normalized-event.ts").NormalizedEvent[] = [];
      for await (const event of result.events) events.push(event);

      expect(events).toEqual([
        expect.objectContaining({ type: "session.started", providerSessionId: "thread-personal-failed" }),
        expect.objectContaining({
          type: "session.error",
          message: "Codex rejected this synthetic request.",
          recoverable: false,
        }),
      ]);
      expect(calls).toHaveLength(1);
      // The per-turn login home links its sessions to the chat's own Codex home
      // first, so the next turn can resume this thread.
      const script = calls[0]?.[1] ?? "";
      const link = personalCodexHomeLinksCommand(".somic-provider-state/codex");
      expect(script).toContain(link);
      expect(script.indexOf(link)).toBeLessThan(script.indexOf('exec "$@"'));
      // The personal route reports shape only, so nothing reaches the
      // diagnostic logger that carries provider text.
      expect(logs).toEqual([]);
    } finally {
      setSandboxDiagnosticLoggerForTest(null);
    }
  });

  test.each([
    0, 1,
  ])("a Codex turn that completes after a tool without a final answer is a finished turn (exit %i)", async (exitCode) => {
    const data = [
      { type: "thread.started", thread_id: "thread-resumed" },
      { type: "item.completed", item: { type: "agent_message", text: "I will inspect it." } },
      {
        type: "item.completed",
        item: {
          id: "command-1",
          type: "command_execution",
          command: "sed -n '1,20p' skill.md",
          aggregated_output: "ok",
        },
      },
      { type: "turn.completed", usage: { input_tokens: 20, cached_input_tokens: 5, output_tokens: 4 } },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
    const { handle, calls } = makeScriptedCodexSandbox([{ data: `${data}\n`, exitCode }]);
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    const result = provider.run({
      cwd: TASK_ROOT,
      filesystemPolicy: TASK_POLICY,
      prompt: "Continue",
      providerSessionId: "thread-resumed",
      abortSignal: new AbortController().signal,
      sandbox: handle,
      sandboxProxyToken: "sbx_x",
    });
    const events: import("../../normalized-event.ts").NormalizedEvent[] = [];
    for await (const event of result.events) events.push(event);

    expect(events.map((event) => event.type)).toEqual([
      "session.started",
      "message",
      "tool_result",
      "session.completed",
    ]);
    expect(calls).toHaveLength(1);
    // A Studio turn already runs in the chat's own Codex home; nothing is linked.
    expect(calls[0]?.[1]).not.toContain("ln -sfn");
  });

  test("does not add resume (or retry) when there is no providerSessionId", async () => {
    const { handle, calls } = makeScriptedCodexSandbox([{ data: "", exitCode: 0 }]);
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    const result = provider.run({
      cwd: TASK_ROOT,
      filesystemPolicy: TASK_POLICY,
      prompt: "hi",
      providerSessionId: null,
      abortSignal: new AbortController().signal,
      sandbox: handle,
      sandboxProxyToken: "sbx_x",
    });
    for await (const _ev of result.events) {
      // drain
    }
    expect(calls.length).toBe(1);
    expect(calls.at(0)).not.toContain("resume");
  });

  test("non-zero exits log redacted stderr diagnostics without exposing them to the user error", async () => {
    const logs: Array<{ exit_code: number; cwd: string; model: string; diagnostics: string }> = [];
    setSandboxDiagnosticLoggerForTest((entry) => logs.push(entry));
    const { handle } = makeScriptedCodexSandbox([
      {
        data: "not-json stdout with sbx_visible_token\n",
        stderr: "proxy auth failed with sk-real-secret and Bearer sbx_secret_token\n",
        exitCode: 1,
      },
    ]);
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" }); // can't reach root cause because: forceCli is the adapter's test-only CLI fallback switch.
    const result = provider.run({
      cwd: TASK_ROOT,
      filesystemPolicy: TASK_POLICY,
      prompt: "hi",
      providerSessionId: null,
      abortSignal: new AbortController().signal,
      sandbox: handle,
      sandboxProxyToken: "sbx_x",
    });

    let message = "";
    try {
      try {
        for await (const _ev of result.events) {
          // drain
        }
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
    } finally {
      setSandboxDiagnosticLoggerForTest(null);
    }

    expect(message).toContain("codex CLI (sandbox) exited 1");
    expect(message).toContain("outcome=fail");
    expect(message).toContain("stderr_bytes=");
    expect(message).not.toContain("sbx_live");
    expect(message).not.toContain("sk-live");
    const logOutput = logs.map((entry) => entry.diagnostics).join("\n");
    expect(logOutput).toContain("proxy auth failed");
    expect(logOutput).toContain("[REDACTED_SK]");
    expect(logOutput).toContain("[REDACTED_SBX]");
    expect(logOutput).not.toContain("sk-real-secret");
    expect(logOutput).not.toContain("sbx_secret_token");
    expect(logOutput).not.toContain("sbx_visible_token");
  });

  test("empty-stderr exit 1 invokes onCliDiagnostic with durable metadata and elapsed_ms", async () => {
    const durable: Array<Record<string, unknown>> = [];
    const { handle } = makeScriptedCodexSandbox([{ data: "", exitCode: 1, stderr: "" }]);
    const provider = new CodexProvider({ forceCli: true, codexCommand: "codex" });
    const before = Date.now();
    let message = "";
    try {
      for await (const _ev of provider.run({
        cwd: TASK_ROOT,
        filesystemPolicy: TASK_POLICY,
        prompt: "hi",
        providerSessionId: null,
        abortSignal: new AbortController().signal,
        sandbox: handle,
        sandboxProxyToken: "sbx_x",
        onCliDiagnostic: (entry) => {
          durable.push(entry as unknown as Record<string, unknown>);
        },
      }).events) {
        // drain
      }
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    const after = Date.now();
    expect(message).toContain("codex CLI (sandbox) exited 1");
    expect(message).toContain("stderr_bytes=0");
    expect(message).not.toContain("diagnostics=");
    expect(durable).toHaveLength(1);
    const [entry] = durable;
    if (!entry) throw new Error("expected a durable Codex CLI diagnostic");
    expect(entry.provider).toBe("codex");
    expect(entry.exit_code).toBe(1);
    expect(entry.stderr_bytes).toBe(0);
    expect(entry.outcome).toBe("fail");
    expect(entry.diagnostics).toBe("");
    expect(typeof entry.elapsed_ms).toBe("number");
    expect(entry.elapsed_ms as number).toBeGreaterThanOrEqual(0);
    expect(entry.elapsed_ms as number).toBeLessThanOrEqual(after - before + 50);
  });
});
