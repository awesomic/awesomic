import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { DetachedCommand, SandboxHandle } from "../../../../sandbox/backend.ts";
import { providerOutputTestPolicy, withProviderOutputFiles } from "../../__tests__/provider-output-fixture.ts";
import type { NormalizedEvent } from "../../normalized-event.ts";
import type { ProviderRunOpts } from "../../provider.ts";
import {
  isOpenCodeCliMissing,
  isOpenCodeSessionNotFound,
  OPENCODE_EMPTY_TURN_MESSAGE,
  OpenCodeProvider,
  setOpenCodeSandboxCleanExitDiagnosticLoggerForTest,
  setOpenCodeSandboxDiagnosticLoggerForTest,
} from "../adapter.ts";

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
const SESSION_NOT_FOUND_LINE =
  'NotFoundError: NotFoundError\n data: {\n  message: "Session not found: ses_stale00000000000000000000",\n},\n';

let savedProxyBase: string | undefined;
beforeAll(() => {
  savedProxyBase = process.env.SANDBOX_PROXY_PUBLIC_BASE_URL;
  process.env.SANDBOX_PROXY_PUBLIC_BASE_URL = PROXY_BASE;
});
afterAll(() => {
  if (savedProxyBase === undefined) delete process.env.SANDBOX_PROXY_PUBLIC_BASE_URL;
  else process.env.SANDBOX_PROXY_PUBLIC_BASE_URL = savedProxyBase;
});

async function collect(events: AsyncIterable<NormalizedEvent>): Promise<NormalizedEvent[]> {
  const out: NormalizedEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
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

interface ScriptedAttempt {
  stdout?: string;
  stderr?: string;
  stderrChunks?: string[];
  exitCode: number;
  /** Aborts right after this attempt's output, before wait(). */
  abortAfter?: AbortController;
  /** Reject runCommandDetached with this error instead of running. */
  spawnError?: Error;
}

function makeScriptedSandbox(scripts: ScriptedAttempt[]) {
  const calls: Array<{
    cmd: string;
    args: string[];
    env: Record<string, string>;
    cwd: string | undefined;
    filesystemPolicy?: ProviderRunOpts["filesystemPolicy"];
  }> = [];
  let i = 0;
  const handle: SandboxHandle = {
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
    async runCommandDetached(
      cmd: string,
      args: string[],
      opts: {
        cwd?: string;
        env?: Record<string, string>;
        filesystemPolicy?: ProviderRunOpts["filesystemPolicy"];
      } = {},
    ): Promise<DetachedCommand> {
      const script = scripts[Math.min(i, scripts.length - 1)];
      if (!script) throw new Error("scripted sandbox requires at least one script");
      i++;
      calls.push({ cmd, args, env: opts.env ?? {}, cwd: opts.cwd, filesystemPolicy: opts.filesystemPolicy });
      if (script.spawnError) throw script.spawnError;
      return {
        cmdId: `c${i}`,
        async *logs() {
          if (script.stdout) yield { stream: "stdout" as const, data: script.stdout };
          if (script.stderr) yield { stream: "stderr" as const, data: script.stderr };
          for (const chunk of script.stderrChunks ?? []) yield { stream: "stderr" as const, data: chunk };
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

const HAPPY_STREAM =
  `${JSON.stringify({ type: "step_start", sessionID: "ses_fresh1", part: { type: "step-start" } })}\n` +
  `${JSON.stringify({ type: "text", sessionID: "ses_fresh1", part: { type: "text", text: "OK" } })}\n` +
  `${JSON.stringify({ type: "step_finish", sessionID: "ses_fresh1", part: { type: "step-finish", tokens: { input: 5, output: 1 } } })}\n`;

describe("opencode sandbox adapter — happy path", () => {
  /**
   * Sibling of the host-lane case in adapter.test.ts. Exit 0, empty stdout, no
   * stale-resume marker and no session to resume, so the self-heal below is not
   * involved — this is purely "the CLI came back clean having produced nothing".
   * Before the fix this yielded session.completed and the user was told the
   * turn Finished.
   */
  test("sandbox lane reports a clean exit that produced nothing as a recoverable failure", async () => {
    const { handle, calls } = makeScriptedSandbox([{ stdout: "", exitCode: 0 }]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    const events = await collect(provider.run(runOpts({ sandbox: handle })).events);

    expect(events.map((e) => e.type)).toEqual(["session.started", "session.error"]);
    expect(events.at(-1)).toMatchObject({
      type: "session.error",
      message: OPENCODE_EMPTY_TURN_MESSAGE,
      recoverable: true,
    });
    expect(events.some((e) => e.type === "session.completed")).toBe(false);
    // One spawn: the empty stream must not be mistaken for a stale-resume retry.
    expect(calls.length).toBe(1);
  });

  /** Sandbox sibling of the host lifecycle/accounting cases in adapter.test.ts. */
  test("sandbox lane does not treat a session-id-only stream as a delivered result", async () => {
    const sessionOnly = `${JSON.stringify({ type: "step_start", sessionID: "ses_only", part: { type: "step-start" } })}\n`;
    const { handle } = makeScriptedSandbox([{ stdout: sessionOnly, exitCode: 0 }]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    const events = await collect(provider.run(runOpts({ sandbox: handle })).events);

    expect(events.at(-1)).toMatchObject({ type: "session.error", message: OPENCODE_EMPTY_TURN_MESSAGE });
    expect(events.some((e) => e.type === "session.completed")).toBe(false);
  });

  test("sandbox lane does not treat a usage-only step_finish as a delivered result", async () => {
    const usageOnly = `${JSON.stringify({ type: "step_finish", sessionID: "ses_only", part: { type: "step-finish", tokens: { input: 5, output: 1 } } })}\n`;
    const { handle } = makeScriptedSandbox([{ stdout: usageOnly, exitCode: 0 }]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    const events = await collect(provider.run(runOpts({ sandbox: handle })).events);

    expect(events.map((e) => e.type)).toEqual([
      "session.started",
      "session.started",
      "usage.delta",
      "context.observed",
      "session.error",
    ]);
    expect(events.at(-1)).toMatchObject({ type: "session.error", message: OPENCODE_EMPTY_TURN_MESSAGE });
  });

  test("runs the CLI in the sandbox with broker env + config and maps the stream", async () => {
    const { handle, calls } = makeScriptedSandbox([{ stdout: HAPPY_STREAM, exitCode: 0 }]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    const events = await collect(provider.run(runOpts({ sandbox: handle })).events);

    expect(events.map((e) => e.type)).toEqual([
      "session.started",
      "session.started", // captured ses_fresh1 from the first part
      "message",
      "usage.delta",
      "context.observed",
      "session.completed",
    ]);
    expect(events[1]).toMatchObject({ type: "session.started", providerSessionId: "ses_fresh1" });

    expect(calls.length).toBe(1);
    const call = calls[0]!;
    // The CLI runs behind the provider-output wrapper, its argv untouched.
    expect(call.cmd).toBe("sh");
    expect(call.args.slice(2, 4)).toEqual(["opencode-output", "opencode"]);
    // Host paths must never ride in argv: the DO runner daemon translates the
    // spawn cwd into the droplet workspace (runner-daemon `confined()`), but
    // argv crosses untranslated — a host --dir kills the CLI on droplets.
    expect(call.args).not.toContain("--dir");
    expect(call.cwd).toBe(TASK_CWD);
    expect(call.args).toContain("openrouter/z-ai/glm-5.3");
    expect(call.env.OPENROUTER_API_KEY).toBe("sbx_openrouter_llm");
    expect(call.env.OPENCODE_DISABLE_MODELS_FETCH).toBe("1");
    const config = JSON.parse(call.env.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(config.provider.openrouter.options.baseURL).toBe(`${PROXY_BASE}/proxy/llm-openrouter/api/v1`);
    expect(config.provider.openrouter.models["z-ai/glm-5.3"]).toBeDefined();
    // `skill: "deny"` arrived with #1664 while this branch was open: opencode's built-in
    // skill tool cannot work under headless `run`, so it is denied rather than left to
    // fail. Asserted in full, not by subset, so a future permission change lands here.
    expect(config.permission).toEqual({ edit: "allow", bash: "allow", webfetch: "allow", skill: "deny" });
  });

  // Regression for #2208 and prod 2026-10-30: an agent-written script that calls
  // Playwright directly must find the baked browser. On a Vercel VM the chat
  // launcher gives every chat command its seeded browser folder
  // (SANDBOX_AGENT_PLAYWRIGHT_BROWSERS_PATH); a provider value would override
  // it, so the provider env leaves the variable out.
  test("leaves the Playwright browser folder to the Vercel chat launcher", async () => {
    const { handle, calls } = makeScriptedSandbox([{ stdout: HAPPY_STREAM, exitCode: 0 }]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    await collect(provider.run(runOpts({ sandbox: handle })).events);

    expect(calls[0]?.env.PLAYWRIGHT_BROWSERS_PATH).toBeUndefined();
  });

  test("passes the exact filesystem authority and policy temp env to the sandbox spawn", async () => {
    const { handle, calls } = makeScriptedSandbox([{ stdout: HAPPY_STREAM, exitCode: 0 }]);
    const filesystemPolicy: NonNullable<ProviderRunOpts["filesystemPolicy"]> = {
      version: 1,
      kind: "agent_project_and_context_v1",
      projectRoot: "/workspace/artifacts/projects/11111111-1111-4111-8111-111111111111",
      contextRoot: "/workspace/artifacts/.somic-chat-contexts/11111111-1111-4111-8111-111111111111/chat-a",
      temporaryRoot: "/workspace/artifacts/.somic-agent-turns/33333333-3333-4333-8333-333333333333",
      runtimeReadExecuteRoots: ["/usr"],
      authReadRoots: [],
    };
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    await collect(
      provider.run(
        runOpts({
          sandbox: handle,
          cwd: filesystemPolicy.projectRoot,
          chatContextRoot: filesystemPolicy.contextRoot,
          filesystemPolicy,
        }),
      ).events,
    );

    expect(calls[0]?.filesystemPolicy).toBe(filesystemPolicy);
    expect(calls[0]?.env).toMatchObject({
      HOME: filesystemPolicy.temporaryRoot,
      TMP: filesystemPolicy.temporaryRoot,
      TMPDIR: filesystemPolicy.temporaryRoot,
      TEMP: filesystemPolicy.temporaryRoot,
    });
  });

  test("uses the DO llm.openrouter rt_ token when per-audience tokens are present", async () => {
    const { handle, calls } = makeScriptedSandbox([{ stdout: HAPPY_STREAM, exitCode: 0 }]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    await collect(
      provider.run(
        runOpts({
          sandbox: handle,
          sandboxProxyToken: undefined,
          sandboxProxyTokens: {
            llmOpenai: "rt_openai",
            llmAnthropic: "rt_anthropic",
            llmCursor: "rt_cursor",
            llmOpenrouter: "rt_openrouter_llm",
            openrouterImage: "rt_openrouter",
            templatesRag: "rt_templates",
            videoStudio: "rt_video_studio",
            appRuntime: "rt_app",
          },
        }),
      ).events,
    );
    expect(calls[0]?.env.OPENROUTER_API_KEY).toBe("rt_openrouter_llm");
  });

  test("folds the in-sandbox MCP subset into OPENCODE_CONFIG_CONTENT (host-only servers dropped)", async () => {
    const { handle, calls } = makeScriptedSandbox([{ stdout: HAPPY_STREAM, exitCode: 0 }]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    await collect(
      provider.run(
        runOpts({
          sandbox: handle,
          mcpServers: {
            browser: {
              type: "stdio",
              command: "/host/must-not-run",
              args: ["run", "src/tools/mcp-browser.ts"],
              env: { DATABASE_URL: "postgresql://must-not-leak" },
            },
            imagegen: { type: "stdio", command: "bun", args: ["run", "src/tools/mcp-imagegen.ts"] },
            deploy: { type: "stdio", command: "bun", args: ["run", "src/tools/mcp-deploy.ts"] },
          } as ProviderRunOpts["mcpServers"],
        }),
      ).events,
    );
    const config = JSON.parse(calls[0]?.env.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(config.mcp.imagegen).toMatchObject({
      type: "local",
      command: ["bun", "/opt/somic-mcp/mcp-imagegen.js"],
    });
    expect(config.mcp.imagegen.environment.OPENROUTER_API_KEY).toBe("sbx_openrouter_image");
    expect(config.mcp.imagegen.environment.OPENROUTER_BASE_URL).toBe(`${PROXY_BASE}/proxy/openrouter/api/v1`);
    expect(config.mcp.browser).toEqual({
      type: "local",
      command: ["bun", "/opt/somic-mcp/mcp-browser.js"],
      enabled: true,
      environment: {
        PLAYWRIGHT_BROWSERS_PATH: "/opt/somic-pw",
        BROWSE_BROKER_URL: `${PROXY_BASE}/proxy/browse`,
        BROWSE_BROKER_TOKEN: "sbx_browser",
        SOMIC_TASK_CWD: TASK_CWD,
      },
    });
    expect(config.mcp.deploy).toBeUndefined();
  });
});

describe("opencode sandbox adapter — session-not-found self-heal", () => {
  /**
   * The resume self-heal is the adapter path that motivates retaining clean-exit
   * stderr at all: a stale `--session` makes the CLI write its reason to stderr
   * and exit 0. `diagnostics` is scoped to one attempt and resets on the retry,
   * so continuing without logging discarded exactly the evidence this change
   * exists to keep — the recovery succeeded, and nothing recorded why it was
   * needed.
   */
  test("retains the FIRST attempt's stderr before retrying, and still recovers", async () => {
    const logs: Array<{ diagnostics: string }> = [];
    setOpenCodeSandboxCleanExitDiagnosticLoggerForTest((entry) => logs.push(entry));
    try {
      const { handle } = makeScriptedSandbox([
        { stdout: "", stderr: SESSION_NOT_FOUND_LINE, exitCode: 0 },
        { stdout: HAPPY_STREAM, exitCode: 0 },
      ]);
      const provider = new OpenCodeProvider({ command: "opencode", env: {} });

      const events = await collect(
        provider.run(
          runOpts({
            sandbox: handle,
            providerSessionId: "ses_stale00000000000000000000",
            prompt: "MINIMAL_CONTINUE_PROMPT",
            loadResumeFallbackPrompt: async () => "FULL_STANDALONE_PROMPT",
          }),
        ).events,
      );

      // Recovery control flow is unchanged: the retry still succeeds.
      expect(events.some((e) => e.type === "session.completed")).toBe(true);
      // And the reason for the retry is now on the record.
      expect(logs.map((l) => l.diagnostics).join("\n")).toContain("Session not found");
    } finally {
      setOpenCodeSandboxCleanExitDiagnosticLoggerForTest(null);
    }
  });

  test("retries once WITHOUT --session on the stderr marker at exit 0 (no silent empty turn)", async () => {
    const { handle, calls } = makeScriptedSandbox([
      { stdout: "", stderr: SESSION_NOT_FOUND_LINE, exitCode: 0 },
      { stdout: HAPPY_STREAM, exitCode: 0 },
    ]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    let fallbackLoads = 0;
    const events = await collect(
      provider.run(
        runOpts({
          sandbox: handle,
          providerSessionId: "ses_stale00000000000000000000",
          prompt: "MINIMAL_CONTINUE_PROMPT",
          loadResumeFallbackPrompt: async () => {
            fallbackLoads++;
            return "FULL_STANDALONE_PROMPT";
          },
        }),
      ).events,
    );

    expect(calls.length).toBe(2);
    expect(fallbackLoads).toBe(1);
    expect(calls[0]?.args).toContain("--session");
    expect(calls[0]?.args).toContain("MINIMAL_CONTINUE_PROMPT");
    expect(calls[1]?.args).not.toContain("--session");
    expect(calls[1]?.args).toContain("FULL_STANDALONE_PROMPT");
    // Exactly one completion — the stale first attempt must NOT synthesize one.
    expect(events.filter((e) => e.type === "session.completed").length).toBe(1);
    // The fresh session id is announced so the loop persists it (heal ONCE).
    expect(events.some((e) => e.type === "session.started" && e.providerSessionId === "ses_fresh1")).toBe(true);
  });

  test("detects the marker when it straddles two stderr chunks", async () => {
    const mid = SESSION_NOT_FOUND_LINE.indexOf("not found");
    const { handle, calls } = makeScriptedSandbox([
      {
        stdout: "",
        stderrChunks: [SESSION_NOT_FOUND_LINE.slice(0, mid), SESSION_NOT_FOUND_LINE.slice(mid)],
        exitCode: 0,
      },
      { stdout: HAPPY_STREAM, exitCode: 0 },
    ]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    await collect(
      provider.run(
        runOpts({
          sandbox: handle,
          providerSessionId: "ses_stale00000000000000000000",
          resumeFallbackPrompt: "Do it",
        }),
      ).events,
    );
    expect(calls.length).toBe(2);
    expect(calls[1]?.args).not.toContain("--session");
  });

  test("a valid resume does not load the lazy fallback", async () => {
    const { handle, calls } = makeScriptedSandbox([{ stdout: HAPPY_STREAM, exitCode: 0 }]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    let fallbackLoads = 0;
    await collect(
      provider.run(
        runOpts({
          sandbox: handle,
          providerSessionId: "ses_existing000000000000000000",
          loadResumeFallbackPrompt: async () => {
            fallbackLoads++;
            throw new Error("must not load");
          },
        }),
      ).events,
    );
    expect(calls.length).toBe(1);
    expect(fallbackLoads).toBe(0);
  });

  test("does not spawn a fresh retry when lazy fallback loading rejects", async () => {
    const { handle, calls } = makeScriptedSandbox([
      { stdout: "", stderr: SESSION_NOT_FOUND_LINE, exitCode: 0 },
      { stdout: HAPPY_STREAM, exitCode: 0 },
    ]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    let fallbackLoads = 0;
    await expect(
      collect(
        provider.run(
          runOpts({
            sandbox: handle,
            providerSessionId: "ses_stale00000000000000000000",
            loadResumeFallbackPrompt: async () => {
              fallbackLoads++;
              throw new Error("task history unavailable");
            },
          }),
        ).events,
      ),
    ).rejects.toThrow("task history unavailable");
    expect(fallbackLoads).toBe(1);
    expect(calls.length).toBe(1);
  });

  test("does NOT retry when real output streamed before the marker", async () => {
    const { handle, calls } = makeScriptedSandbox([
      { stdout: HAPPY_STREAM, stderr: SESSION_NOT_FOUND_LINE, exitCode: 0 },
    ]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    const events = await collect(
      provider.run(runOpts({ sandbox: handle, providerSessionId: "ses_stale00000000000000000000" })).events,
    );
    expect(calls.length).toBe(1);
    expect(events.filter((e) => e.type === "session.completed").length).toBe(1);
  });

  test("does NOT spawn a retry when the turn aborts mid-stream", async () => {
    const ac = new AbortController();
    const { handle, calls } = makeScriptedSandbox([
      { stdout: "", stderr: SESSION_NOT_FOUND_LINE, exitCode: 0, abortAfter: ac },
      { stdout: HAPPY_STREAM, exitCode: 0 },
    ]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    const events = await collect(
      provider.run(
        runOpts({ sandbox: handle, providerSessionId: "ses_stale00000000000000000000", abortSignal: ac.signal }),
      ).events,
    );
    expect(calls.length).toBe(1);
    // Aborted turn: no synthetic completion either.
    expect(events.filter((e) => e.type === "session.completed").length).toBe(0);
  });

  test("no --session and no retry machinery when there is no providerSessionId", async () => {
    const { handle, calls } = makeScriptedSandbox([{ stdout: HAPPY_STREAM, exitCode: 0 }]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    await collect(provider.run(runOpts({ sandbox: handle })).events);
    expect(calls.length).toBe(1);
    expect(calls[0]?.args).not.toContain("--session");
  });
});

describe("opencode sandbox adapter — failure modes", () => {
  test("exit 127 surfaces the stale-image operator message instead of a bare error", async () => {
    const { handle } = makeScriptedSandbox([
      { stdout: "", stderr: "bash: opencode: command not found\n", exitCode: 127 },
    ]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    const events = await collect(provider.run(runOpts({ sandbox: handle })).events);
    const last = events.at(-1) as { type: string; message: string; recoverable: boolean };
    expect(last.type).toBe("session.error");
    expect(last.recoverable).toBe(false);
    expect(last.message).toContain("not installed in this isolated runtime");
  });

  test("a THROWN spawn (DO runner ENOENT → RPC error) maps to the same operator message", async () => {
    const { handle } = makeScriptedSandbox([
      {
        stdout: "",
        exitCode: 0,
        spawnError: new Error("runner rpc: spawn failed: Executable not found in $PATH: opencode"),
      },
    ]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    const events = await collect(provider.run(runOpts({ sandbox: handle })).events);
    const last = events.at(-1) as { type: string; message: string };
    expect(last.type).toBe("session.error");
    expect(last.message).toContain("not installed in this isolated runtime");
  });

  test("an unrelated spawn error still rejects the turn (no silent mapping)", async () => {
    const { handle } = makeScriptedSandbox([
      { stdout: "", exitCode: 0, spawnError: new Error("runner rpc: 503 acquire budget exhausted") },
    ]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    await expect(collect(provider.run(runOpts({ sandbox: handle })).events)).rejects.toThrow(
      "acquire budget exhausted",
    );
  });

  test("non-zero exits log redacted diagnostics and throw without exposing them", async () => {
    const logs: Array<{ exit_code: number; diagnostics: string }> = [];
    setOpenCodeSandboxDiagnosticLoggerForTest((entry) => logs.push(entry));
    try {
      const { handle } = makeScriptedSandbox([
        { stdout: "", stderr: "broker refused: Bearer sbx_secret and rt_do_secret and sk-upstream\n", exitCode: 2 },
      ]);
      const provider = new OpenCodeProvider({ command: "opencode", env: {} });
      let message = "";
      try {
        await collect(provider.run(runOpts({ sandbox: handle })).events);
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toContain("opencode CLI (sandbox) exited 2");
      expect(message).toContain("outcome=fail");
      expect(message).toContain("stderr_bytes=");
      expect(message).not.toContain("diagnostics=");
      expect(message).not.toContain("broker refused");
      expect(message).not.toContain("rt_secret");
      expect(message).not.toContain("sk-secret");
      const joined = logs.map((l) => l.diagnostics).join("\n");
      expect(joined).toContain("broker refused");
      expect(joined).not.toContain("sbx_secret");
      expect(joined).not.toContain("rt_do_secret");
      expect(joined).not.toContain("sk-upstream");
    } finally {
      setOpenCodeSandboxDiagnosticLoggerForTest(null);
    }
  });

  test("empty-stderr exit 1 invokes onCliDiagnostic with durable metadata", async () => {
    const durable: Array<Record<string, unknown>> = [];
    const { handle } = makeScriptedSandbox([{ stdout: "", stderr: "", exitCode: 1 }]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    let message = "";
    try {
      await collect(
        provider.run(
          runOpts({
            sandbox: handle,
            onCliDiagnostic: (entry) => {
              durable.push(entry as unknown as Record<string, unknown>);
            },
          }),
        ).events,
      );
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("opencode CLI (sandbox) exited 1");
    expect(message).toContain("stderr_bytes=0");
    expect(message).not.toContain("diagnostics=");
    expect(durable).toHaveLength(1);
    expect(durable[0]!.provider).toBe("opencode");
    expect(durable[0]!.exit_code).toBe(1);
    expect(durable[0]!.stderr_bytes).toBe(0);
    expect(durable[0]!.outcome).toBe("fail");
    expect(durable[0]!.diagnostics).toBe("");
    expect(typeof durable[0]!.elapsed_ms).toBe("number");
    expect(durable[0]!.elapsed_ms as number).toBeGreaterThanOrEqual(0);
  });

  /**
   * A clean exit is not proof of a clean turn. The resume self-heal in this same
   * adapter exists because the CLI fails while exiting 0, and everything it
   * wrote to stderr used to be discarded on that path — which is why the
   * production `skill` tool failures (33 events / 8 sessions / 2 dead sessions
   * in 7 days, measured 2026-08-06) left no evidence of what refused the
   * connection.
   */
  test("a clean exit that still produced stderr retains it instead of discarding it", async () => {
    const logs: Array<{ diagnostics: string }> = [];
    setOpenCodeSandboxCleanExitDiagnosticLoggerForTest((entry) => logs.push(entry));
    try {
      const { handle } = makeScriptedSandbox([
        { stdout: HAPPY_STREAM, stderr: "Unable to connect. Is the computer able to access the url?\n", exitCode: 0 },
      ]);
      const provider = new OpenCodeProvider({ command: "opencode", env: {} });

      // The turn still succeeds: this preserves evidence, it does not fail turns.
      const events = await collect(provider.run(runOpts({ sandbox: handle })).events);
      expect(events.some((e) => e.type === "session.completed")).toBe(true);

      expect(logs.map((l) => l.diagnostics).join("\n")).toContain("Unable to connect");
    } finally {
      setOpenCodeSandboxCleanExitDiagnosticLoggerForTest(null);
    }
  });

  test("a clean exit with no stderr logs nothing, so healthy turns stay quiet", async () => {
    const logs: Array<{ diagnostics: string }> = [];
    setOpenCodeSandboxCleanExitDiagnosticLoggerForTest((entry) => logs.push(entry));
    try {
      const { handle } = makeScriptedSandbox([{ stdout: HAPPY_STREAM, exitCode: 0 }]);
      const provider = new OpenCodeProvider({ command: "opencode", env: {} });
      await collect(provider.run(runOpts({ sandbox: handle })).events);

      // The overwhelming majority of turns are this one. Logging here would
      // bury the signal the change exists to surface.
      expect(logs).toEqual([]);
    } finally {
      setOpenCodeSandboxCleanExitDiagnosticLoggerForTest(null);
    }
  });

  test("clean-exit diagnostics are redacted with the same rules as the failure path", async () => {
    const logs: Array<{ diagnostics: string }> = [];
    setOpenCodeSandboxCleanExitDiagnosticLoggerForTest((entry) => logs.push(entry));
    try {
      const { handle } = makeScriptedSandbox([
        {
          stdout: HAPPY_STREAM,
          stderr: "broker refused: Bearer sbx_secret and rt_do_secret and sk-upstream\n",
          exitCode: 0,
        },
      ]);
      const provider = new OpenCodeProvider({ command: "opencode", env: {} });
      await collect(provider.run(runOpts({ sandbox: handle })).events);

      const joined = logs.map((l) => l.diagnostics).join("\n");
      // Retaining more output must not widen what reaches operational logs.
      expect(joined).toContain("broker refused");
      expect(joined).not.toContain("sbx_secret");
      expect(joined).not.toContain("rt_do_secret");
      expect(joined).not.toContain("sk-upstream");
    } finally {
      setOpenCodeSandboxCleanExitDiagnosticLoggerForTest(null);
    }
  });

  test("fails closed with the broker message when the run carries no proxy token", async () => {
    const { handle, calls } = makeScriptedSandbox([{ stdout: HAPPY_STREAM, exitCode: 0 }]);
    const provider = new OpenCodeProvider({ command: "opencode", env: {} });
    const events = await collect(
      provider.run(runOpts({ sandbox: handle, sandboxProxyToken: undefined, sandboxProxyTokens: undefined })).events,
    );
    expect(events.map((e) => e.type)).toEqual(["session.started", "session.error"]);
    expect((events.at(-1) as { message: string }).message).toContain("model broker");
    expect(calls.length).toBe(0);
  });

  test("fails closed when the worker has no proxy public base URL configured", async () => {
    const saved = process.env.SANDBOX_PROXY_PUBLIC_BASE_URL;
    delete process.env.SANDBOX_PROXY_PUBLIC_BASE_URL;
    try {
      const { handle, calls } = makeScriptedSandbox([{ stdout: HAPPY_STREAM, exitCode: 0 }]);
      const provider = new OpenCodeProvider({ command: "opencode", env: {} });
      const events = await collect(provider.run(runOpts({ sandbox: handle })).events);
      expect(events.map((e) => e.type)).toEqual(["session.started", "session.error"]);
      expect(calls.length).toBe(0);
    } finally {
      process.env.SANDBOX_PROXY_PUBLIC_BASE_URL = saved;
    }
  });
});

describe("marker + missing-CLI predicates", () => {
  test("isOpenCodeSessionNotFound matches the verified CLI stderr and nothing else", () => {
    expect(isOpenCodeSessionNotFound(SESSION_NOT_FOUND_LINE)).toBe(true);
    expect(isOpenCodeSessionNotFound('{"type":"text"}')).toBe(false);
    expect(isOpenCodeSessionNotFound("NotFoundError: model missing")).toBe(false);
  });

  test("isOpenCodeCliMissing matches exit 127 and spawn-shaped not-found messages", () => {
    expect(isOpenCodeCliMissing(127, "")).toBe(true);
    expect(isOpenCodeCliMissing(1, "opencode: command not found")).toBe(true);
    expect(isOpenCodeCliMissing(0, "Executable not found in $PATH: opencode")).toBe(true);
    expect(isOpenCodeCliMissing(0, "spawn ENOENT")).toBe(true);
    expect(isOpenCodeCliMissing(1, "some other failure")).toBe(false);
  });
});
