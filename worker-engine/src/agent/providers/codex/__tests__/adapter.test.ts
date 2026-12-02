import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Codex } from "@openai/codex-sdk";
import { DEFAULT_MODEL_BY_PROVIDER } from "@/agent/default-models.ts";
import { checkHostChatIsolationAtBoot, systemHostChatIsolationProbe } from "@/runtime/host-chat-isolation.ts";
import { replaceStoredServerProviderKeys, setStoredServerProviderKey } from "@/shared/server-provider-keys.ts";
import { agentProcessEnvForAuth } from "../../agent-env.ts";
import { remoteMcpHeaderEnvName } from "../../remote-mcp-bridge.ts";
import {
  CodexProvider,
  codexAccessErrorMessage,
  codexOptionsForWorkspace,
  codexSandboxModeFromEnv,
  mergeCodexConfig,
  normalizeCodexOptions,
  resolveCodexSandboxMode,
  setLocalDiagnosticLoggerForTest,
} from "../adapter.ts";
import { CODEX_REASONING_SUMMARY, codexCliArgs, codexCliMcpConfigArgs } from "../tool-config.ts";

const TOOL_ORDINAL_AUTHORIZATION_HEADER_ENV = remoteMcpHeaderEnvName("tool_ordinal", "Authorization");
const TOOL_DOCS_AUTHORIZATION_HEADER_ENV = remoteMcpHeaderEnvName("tool_docs", "Authorization");

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
// Every path here is created under one private temp root. A shared CI host
// already holds `/tmp/ws` and `/tmp/projects/...` from another job — often owned
// by a different user — so a fixed name fails with EACCES on the runner while
// passing on a laptop that happens to own it.
const TEST_TMP_ROOT = mkdtempSync(join(tmpdir(), "codex-adapter-"));
const PROJECT_ROOT = join(TEST_TMP_ROOT, "projects", PROJECT_ID);
const CHAT_CONTEXT_ROOT = join(TEST_TMP_ROOT, ".somic-chat-contexts", PROJECT_ID, "chat-a");

// The run path opens the turn cwd to derive provider state directories, so a
// made-up path is no longer a harmless placeholder — `/tmp/work` failed every
// case that actually starts a turn with ENOENT. One real directory per run also
// keeps two workspaces testing at once from sharing it.
const WORK_ROOT = mkdtempSync(join(tmpdir(), "codex-adapter-work-"));

afterAll(() => {
  rmSync(WORK_ROOT, { recursive: true, force: true });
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

describe("mergeCodexConfig", () => {
  test("maps stdio and http MCP servers into Codex config without leaking HTTP secrets", () => {
    expect(
      mergeCodexConfig(
        { show_raw_agent_reasoning: true },
        {
          smoke: { command: "/bin/echo", args: ["ok"], env: { A: "B" } },
          tool_docs: { type: "http", url: "https://example.test/mcp", headers: { Authorization: "Bearer token" } },
        },
        ["mcp__tool_docs__search"],
      ),
    ).toEqual({
      show_raw_agent_reasoning: true,
      features: { plugins: false, shell_snapshot: false },
      skills: { bundled: { enabled: false } },
      shell_environment_policy: { exclude: ["SOMIC_MCP_HEADER_*"] },
      mcp_servers: {
        smoke: { enabled: true, command: "/bin/echo", args: ["ok"], env: { A: "B" }, tool_timeout_sec: 86400 },
        tool_docs: {
          enabled: true,
          command: "bun",
          args: ["run", expect.stringContaining("src/tools/mcp-remote-proxy.ts")],
          env: {
            SOMIC_REMOTE_MCP_ENDPOINT_URL: "https://example.test/mcp",
            SOMIC_REMOTE_MCP_HEADER_ENV_JSON: JSON.stringify({
              Authorization: TOOL_DOCS_AUTHORIZATION_HEADER_ENV,
            }),
            SOMIC_REMOTE_MCP_ALLOWED_TOOLS_JSON: JSON.stringify(["search"]),
          },
          // Codex hands a stdio child only named vars, so the header value must be listed.
          env_vars: [TOOL_DOCS_AUTHORIZATION_HEADER_ENV],
          tool_timeout_sec: 86400,
        },
      },
    });
  });

  test("preserves existing MCP server config while adding runtime servers", () => {
    expect(
      mergeCodexConfig(
        {
          mcp_servers: {
            existing: { enabled: true, command: "existing" },
          },
        },
        {
          smoke: { command: "/bin/echo" },
        },
      ),
    ).toEqual({
      features: { plugins: false },
      skills: { bundled: { enabled: false } },
      mcp_servers: {
        existing: { enabled: true, command: "existing" },
        smoke: { enabled: true, command: "/bin/echo", args: [], env: {}, tool_timeout_sec: 86400 },
      },
    });
  });

  test("keeps the plugin marketplace off on the host SDK path without overriding explicit features", () => {
    expect(mergeCodexConfig(undefined, undefined)).toEqual({
      features: { plugins: false },
      skills: { bundled: { enabled: false } },
    });
    expect(mergeCodexConfig({ features: { plugins: true, apps: false } } as never, undefined)).toEqual({
      features: { plugins: true, apps: false },
      skills: { bundled: { enabled: false } },
    });
  });

  const KEYED_APP = {
    tool_docs: { type: "http", url: "https://example.test/mcp", headers: { Authorization: "Bearer token" } },
  } as never;

  test("host SDK config protects the agent shell only when a keyed app is mounted", () => {
    const keyed = mergeCodexConfig(
      {
        features: { shell_snapshot: true },
        shell_environment_policy: { exclude: ["AWS_*"], inherit: "core" },
      } as never,
      KEYED_APP,
      ["mcp__tool_docs__search"],
    ) as Record<string, unknown>;
    expect(keyed.features).toMatchObject({ shell_snapshot: false });
    expect(keyed.shell_environment_policy).toEqual({ inherit: "core", exclude: ["AWS_*", "SOMIC_MCP_HEADER_*"] });

    const unkeyed = mergeCodexConfig(
      undefined,
      {
        tool_docs: { type: "http", url: "https://example.test/mcp" },
      } as never,
      ["mcp__tool_docs__search"],
    ) as Record<string, unknown>;
    expect(unkeyed.features).toEqual({ plugins: false });
    expect(unkeyed.shell_environment_policy).toBeUndefined();
  });

  test("CLI args carry both switches only when the turn's MCP env holds a header value", () => {
    const headerEnv = { [remoteMcpHeaderEnvName("tool_docs", "Authorization")]: "Bearer token" };
    const keyed = codexCliArgs({ cwd: null, prompt: "-", mcpEnv: headerEnv }).join(" ");
    expect(keyed).toContain("features.shell_snapshot=false");
    expect(keyed).toContain('shell_environment_policy.exclude=["SOMIC_MCP_HEADER_*"]');
    const unkeyed = codexCliArgs({ cwd: null, prompt: "-", mcpEnv: {} }).join(" ");
    expect(unkeyed).not.toContain("shell_snapshot");
    expect(unkeyed).not.toContain("shell_environment_policy");
  });
});

describe("codex CLI fallback config", () => {
  // The host lane is process-wide. These tests assert the confined argv shape,
  // so pin it to "outside the image" (CI's state) and give the real answer back
  // after; the lane's own argv lives in runtime/__tests__/host-chat-launch.test.ts.
  const quiet = { info() {}, warn() {} };
  beforeAll(() => {
    const outsideImage = { ...systemHostChatIsolationProbe, helperPresent: () => false };
    checkHostChatIsolationAtBoot({ vercelToken: null, vercelOidcToken: null }, quiet, outsideImage);
  });
  afterAll(() => {
    checkHostChatIsolationAtBoot({ vercelToken: "restore", vercelOidcToken: null }, quiet);
  });
  test("builds an exec command for a fresh workspace turn", () => {
    expect(codexCliArgs({ cwd: WORK_ROOT, prompt: "Do it" })).toEqual([
      "--cd",
      WORK_ROOT,
      "--sandbox",
      "workspace-write",
      "--ask-for-approval",
      "never",
      "exec",
      "--json",
      "--ignore-user-config",
      "--ignore-rules",
      "--skip-git-repo-check",
      "-c",
      "features.plugins=false",
      "-c",
      "skills.bundled.enabled=false",
      "-c",
      'model_reasoning_summary="detailed"',
      "Do it",
    ]);
  });

  test("passes an explicit model to the CLI fallback when configured", () => {
    expect(codexCliArgs({ cwd: WORK_ROOT, prompt: "Do it", model: "gpt-5-codex" })).toContain("gpt-5-codex");
  });

  test("passes each GPT-5.6 tier and GPT-6 Astra unchanged to the CLI fallback", () => {
    for (const model of ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-6-astra"] as const) {
      expect(codexCliArgs({ cwd: WORK_ROOT, prompt: "Do it", model })).toContain(model);
    }
  });

  // This case used to pin a `CODEX_DEFAULT_MODEL = "gpt-5.5"` that Codex alone
  // declared, while the routing layer's `DEFAULT_MODEL_BY_PROVIDER.codex` said
  // `gpt-5.6-terra`. Pinning the literal is what kept the two apart: a turn was
  // announced and billed as Terra and executed as GPT-5.5, at twice the rate.
  // The adapter no longer has a default to pin — it resolves the shared one.
  test("defaults a model-less Codex turn to the routing layer's default", () => {
    const starts: unknown[] = [];
    const codex = {
      startThread(options: unknown) {
        starts.push(options);
        return { runStreamed: async () => ({ events: (async function* () {})() }) };
      },
    } as unknown as Codex;
    const provider = new CodexProvider({ codex, codexOptions: { apiKey: "key", env: {} } });
    provider.run({
      cwd: WORK_ROOT,
      providerSessionId: null,
      prompt: "Do it",
      abortSignal: new AbortController().signal,
    });
    expect(starts[0]).toMatchObject({ model: DEFAULT_MODEL_BY_PROVIDER.codex });
  });

  test("passes explicit reasoning effort to the CLI fallback when configured", () => {
    expect(codexCliArgs({ cwd: WORK_ROOT, prompt: "Do it", reasoningEffort: "high" })).toContain(
      'model_reasoning_effort="high"',
    );
  });

  test("requests detailed reasoning summaries from the CLI fallback", () => {
    expect(CODEX_REASONING_SUMMARY).toBe("detailed");
    expect(codexCliArgs({ cwd: WORK_ROOT, prompt: "Do it" })).toContain('model_reasoning_summary="detailed"');
  });

  test("passes an explicit GPT-5.6 model and reasoning effort to SDK thread options", () => {
    const starts: unknown[] = [];
    const codex = {
      startThread(options: unknown) {
        starts.push(options);
        return { runStreamed: async () => ({ events: (async function* () {})() }) };
      },
    } as unknown as Codex;
    const provider = new CodexProvider({ codex, codexOptions: { apiKey: "key", env: {} } });
    provider.run({
      cwd: WORK_ROOT,
      providerSessionId: null,
      prompt: "Do it",
      model: "gpt-5.6-sol",
      reasoningEffort: "xhigh",
      abortSignal: new AbortController().signal,
    });
    expect(starts[0]).toMatchObject({ model: "gpt-5.6-sol", modelReasoningEffort: "xhigh" });
  });

  test("resumes an existing SDK thread instead of starting a fresh one", async () => {
    const calls: string[] = [];
    const resumes: unknown[] = [];
    const codex = {
      startThread() {
        calls.push("start");
        return { runStreamed: async () => ({ events: (async function* () {})() }) };
      },
      resumeThread(threadId: string, options: unknown) {
        calls.push(`resume:${threadId}`);
        resumes.push(options);
        return { runStreamed: async () => ({ events: (async function* () {})() }) };
      },
    } as unknown as Codex;
    const provider = new CodexProvider({ codex, codexOptions: { apiKey: "key", env: {} } });
    const result = provider.run({
      cwd: WORK_ROOT,
      providerSessionId: "thread-1",
      prompt: "Continue",
      model: "gpt-5.5",
      abortSignal: new AbortController().signal,
    });

    const events = [];
    for await (const event of result.events) events.push(event);

    expect(calls).toEqual(["resume:thread-1"]);
    expect(resumes[0]).toMatchObject({ workingDirectory: WORK_ROOT, model: "gpt-5.5" });
    expect(events[0]).toEqual({ type: "session.started", provider: "codex", providerSessionId: "thread-1" });
  });

  test("passes resolved sandbox mode to SDK thread options", () => {
    const starts: unknown[] = [];
    const codex = {
      startThread(options: unknown) {
        starts.push(options);
        return { runStreamed: async () => ({ events: (async function* () {})() }) };
      },
    } as unknown as Codex;
    const provider = new CodexProvider({
      codex,
      codexOptions: { apiKey: "key", env: { CODEX_SANDBOX_MODE: "danger-full-access" } },
    });
    provider.run({
      cwd: WORK_ROOT,
      providerSessionId: null,
      prompt: "Do it",
      abortSignal: new AbortController().signal,
    });
    expect(starts[0]).toMatchObject({ sandboxMode: "danger-full-access" });
  });

  test("honors an explicit CODEX_SANDBOX_MODE env over a per-run sandbox-mode request (AGENTS.md § Conditional gotchas)", () => {
    // An Agent Fusion child may request `read-only`, but an operator's explicit
    // CODEX_SANDBOX_MODE must still win — it is the documented escape hatch and
    // must NOT be silently downgraded to a nested OS sandbox that breaks in
    // Docker.
    const starts: unknown[] = [];
    const codex = {
      startThread(options: unknown) {
        starts.push(options);
        return { runStreamed: async () => ({ events: (async function* () {})() }) };
      },
    } as unknown as Codex;
    const provider = new CodexProvider({
      codex,
      codexOptions: { apiKey: "key", env: { CODEX_SANDBOX_MODE: "danger-full-access" } },
    });
    provider.run({
      cwd: WORK_ROOT,
      providerSessionId: null,
      prompt: "Do it",
      abortSignal: new AbortController().signal,
      sandboxMode: "read-only",
    });
    expect(starts[0]).toMatchObject({ sandboxMode: "danger-full-access" });
  });

  test("passes a per-run sandbox-mode request through when no explicit env override is set", () => {
    // Outside Docker (the test host has no /.dockerenv) the requested mode is
    // honored as-is — this is the bare-local-dev path.
    const starts: unknown[] = [];
    const codex = {
      startThread(options: unknown) {
        starts.push(options);
        return { runStreamed: async () => ({ events: (async function* () {})() }) };
      },
    } as unknown as Codex;
    const provider = new CodexProvider({ codex, codexOptions: { apiKey: "key", env: {} } });
    provider.run({
      cwd: WORK_ROOT,
      providerSessionId: null,
      prompt: "Do it",
      abortSignal: new AbortController().signal,
      sandboxMode: "read-only",
    });
    expect(starts[0]).toMatchObject({ sandboxMode: "read-only" });
  });

  test("builds a resume command with MCP server config", () => {
    expect(
      codexCliArgs({
        cwd: WORK_ROOT,
        providerSessionId: "thread-1",
        prompt: "Continue",
        mcpServers: {
          smoke: { enabled: true, command: "/usr/bin/node", args: ["/tmp/server.mjs"], env: { A: "B" } },
        },
      }),
    ).toEqual([
      "--cd",
      WORK_ROOT,
      "--sandbox",
      "workspace-write",
      "--ask-for-approval",
      "never",
      "exec",
      "resume",
      "--json",
      "--ignore-user-config",
      "--ignore-rules",
      "--skip-git-repo-check",
      "-c",
      "features.plugins=false",
      "-c",
      "skills.bundled.enabled=false",
      "-c",
      'model_reasoning_summary="detailed"',
      "-c",
      "mcp_servers.smoke.enabled=true",
      "-c",
      "mcp_servers.smoke.tool_timeout_sec=86400",
      "-c",
      'mcp_servers.smoke.command="/usr/bin/node"',
      "-c",
      'mcp_servers.smoke.args=["/tmp/server.mjs"]',
      "-c",
      'mcp_servers.smoke.env.A="B"',
      "thread-1",
      "Continue",
    ]);
  });

  test("maps CLI MCP config args from mapped servers", () => {
    expect(
      codexCliMcpConfigArgs({
        docs: {
          enabled: true,
          url: "https://example.test/mcp",
          http_headers: { "X-Api-Key": "secret" },
          env_http_headers: { Authorization: "SOMIC_MCP_DOCS_AUTHORIZATION_HEADER" },
        },
      }),
    ).toEqual([
      "mcp_servers.docs.enabled=true",
      "mcp_servers.docs.tool_timeout_sec=86400",
      'mcp_servers.docs.url="https://example.test/mcp"',
      'mcp_servers.docs.http_headers.X-Api-Key="secret"',
      'mcp_servers.docs.env_http_headers.Authorization="SOMIC_MCP_DOCS_AUTHORIZATION_HEADER"',
    ]);
  });

  test("passes Studio Plan MCP through Codex CLI config", () => {
    expect(
      codexCliMcpConfigArgs({
        studio_plan: {
          enabled: true,
          command: "bun",
          args: ["run", "/worker/src/tools/mcp-studio-plan.ts"],
          env: { SOMIC_TASK_CWD: "/tmp/task" },
        },
      }),
    ).toEqual([
      "mcp_servers.studio_plan.enabled=true",
      "mcp_servers.studio_plan.tool_timeout_sec=86400",
      'mcp_servers.studio_plan.command="bun"',
      'mcp_servers.studio_plan.args=["run","/worker/src/tools/mcp-studio-plan.ts"]',
      'mcp_servers.studio_plan.env.SOMIC_TASK_CWD="/tmp/task"',
    ]);
  });

  test("maps bearer token env var for CLI MCP config args", () => {
    expect(
      codexCliMcpConfigArgs({
        docs: {
          enabled: true,
          url: "https://example.test/mcp",
          bearer_token_env_var: "DOCS_TOKEN",
        },
      }),
    ).toEqual([
      "mcp_servers.docs.enabled=true",
      "mcp_servers.docs.tool_timeout_sec=86400",
      'mcp_servers.docs.url="https://example.test/mcp"',
      'mcp_servers.docs.bearer_token_env_var="DOCS_TOKEN"',
    ]);
  });

  test("uses Codex-safe namespaced MCP server keys for CLI fallback config", () => {
    expect(
      codexCliMcpConfigArgs({
        tool_docs: { enabled: true, url: "https://docs.example.test/mcp" },
      }),
    ).toEqual([
      "mcp_servers.tool_docs.enabled=true",
      "mcp_servers.tool_docs.tool_timeout_sec=86400",
      'mcp_servers.tool_docs.url="https://docs.example.test/mcp"',
    ]);
  });

  test("rejects dotted MCP server keys before Codex CLI sees broken config", () => {
    expect(() =>
      codexCliMcpConfigArgs({
        "tool.docs": { enabled: true, url: "https://docs.example.test/mcp" },
      }),
    ).toThrow("Codex CLI MCP server key");
  });

  test("requires explicit CLI fallback when API keys are unavailable", () => {
    const provider = new CodexProvider({ codexOptions: { env: {} } });
    expect(() =>
      provider.run({
        cwd: WORK_ROOT,
        providerSessionId: null,
        prompt: "Do it",
        abortSignal: new AbortController().signal,
      }),
    ).toThrow(codexAccessErrorMessage());
  });

  test("maps OPENAI_API_KEY env to SDK apiKey", () => {
    expect(normalizeCodexOptions({ env: { OPENAI_API_KEY: "openai-key" } }).apiKey).toBe("openai-key");
  });

  test("allows local Docker workers to override the SDK sandbox mode", () => {
    expect(codexSandboxModeFromEnv({ CODEX_SANDBOX_MODE: "danger-full-access" })).toBe("danger-full-access");
    expect(codexSandboxModeFromEnv({ CODEX_SANDBOX_MODE: "workspace-write" }, true)).toBe("workspace-write");
    expect(codexSandboxModeFromEnv({ CODEX_SANDBOX_MODE: "bogus" }, false)).toBe("workspace-write");
    expect(codexSandboxModeFromEnv({ CODEX_SANDBOX_MODE: "bogus" }, true)).toBe("danger-full-access");
    expect(codexSandboxModeFromEnv({}, false)).toBe("workspace-write");
    expect(codexSandboxModeFromEnv({}, true)).toBe("danger-full-access");
  });

  test("resolveCodexSandboxMode escalates a non-Docker-safe per-run request inside Docker (AGENTS.md § Conditional gotchas)", () => {
    // Docker: a Fusion child's read-only/workspace-write request would make Codex
    // nest its own bubblewrap/landlock sandbox and fail ("No permissions to
    // create a new namespace"), so escalate to danger-full-access. Read-only
    // intent stays enforced by allowedTools/permissionMode upstream.
    expect(resolveCodexSandboxMode("read-only", {}, true)).toBe("danger-full-access");
    expect(resolveCodexSandboxMode("workspace-write", {}, true)).toBe("danger-full-access");
    expect(resolveCodexSandboxMode("danger-full-access", {}, true)).toBe("danger-full-access");
    // Outside Docker the requested mode is honored as-is.
    expect(resolveCodexSandboxMode("read-only", {}, false)).toBe("read-only");
    expect(resolveCodexSandboxMode("workspace-write", {}, false)).toBe("workspace-write");
    // Explicit operator env always wins, in or out of Docker, request or not.
    expect(resolveCodexSandboxMode("read-only", { CODEX_SANDBOX_MODE: "danger-full-access" }, true)).toBe(
      "danger-full-access",
    );
    expect(resolveCodexSandboxMode("danger-full-access", { CODEX_SANDBOX_MODE: "read-only" }, false)).toBe("read-only");
    // No request falls back to the env/Docker default (matches codexSandboxModeFromEnv).
    expect(resolveCodexSandboxMode(undefined, {}, true)).toBe("danger-full-access");
    expect(resolveCodexSandboxMode(undefined, {}, false)).toBe("workspace-write");
  });

  test("passes the resolved sandbox mode to spawned CLI fallback args", async () => {
    const originalSpawn = Bun.spawn;
    const originalEnv = { ...process.env };
    const spawnedCommands: string[][] = [];
    const spawnedEnv: Array<Record<string, string | undefined> | undefined> = [];
    process.env.DATABASE_URL = "postgresql://worker:secret@db/app";
    process.env.SOMIC_SECRET_ENC_KEY = "master-key";
    process.env.OPENROUTER_API_KEY = "openrouter-key";
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = ((
      command: string[],
      options?: { env?: Record<string, string> },
    ) => {
      spawnedCommands.push(command);
      spawnedEnv.push(options?.env);
      return {
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        }),
        stderr: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        }),
        exited: Promise.resolve(0),
        kill() {},
      };
    }) as typeof Bun.spawn;

    try {
      const provider = new CodexProvider({
        codexCommand: "codex-test",
        codexOptions: { env: { CODEX_SANDBOX_MODE: "danger-full-access" } },
        forceCli: true,
      });
      const run = provider.run({
        cwd: WORK_ROOT,
        providerSessionId: null,
        prompt: "Do it",
        mcpServers: {
          tool_ordinal: {
            type: "http",
            url: "https://app.tryordinal.com/mcp",
            headers: { Authorization: "Bearer ordinal-token" },
          },
        },
        allowedTools: [
          "Read",
          "mcp__tool_ordinal__ordinal_get_workspace_context",
          "mcp__tool_ordinal__ordinal_search_content",
        ],
        abortSignal: new AbortController().signal,
      });
      for await (const _event of run.events) {
        // exhaust the CLI stream so Bun.spawn is invoked
      }

      expect(spawnedCommands[0]?.slice(0, 5)).toEqual([
        "codex-test",
        "--cd",
        WORK_ROOT,
        "--sandbox",
        "danger-full-access",
      ]);
      expect(spawnedEnv[0]?.DATABASE_URL).toBeUndefined();
      expect(spawnedEnv[0]?.SOMIC_SECRET_ENC_KEY).toBeUndefined();
      expect(spawnedEnv[0]?.OPENROUTER_API_KEY).toBeUndefined();
      expect(spawnedEnv[0]?.CODEX_HOME).toBe(`${WORK_ROOT}/.somic-provider-state/codex`);
      expect(spawnedEnv[0]?.[TOOL_ORDINAL_AUTHORIZATION_HEADER_ENV]).toBe("Bearer ordinal-token");
      expect(spawnedCommands[0]?.join(" ")).toContain(
        'mcp_servers.tool_ordinal.env.SOMIC_REMOTE_MCP_ENDPOINT_URL="https://app.tryordinal.com/mcp"',
      );
      expect(spawnedCommands[0]?.join(" ")).toContain("mcp-remote-proxy.ts");
      expect(spawnedCommands[0]?.join(" ")).toContain(TOOL_ORDINAL_AUTHORIZATION_HEADER_ENV);
      expect(spawnedCommands[0]?.join(" ")).toContain("SOMIC_REMOTE_MCP_ALLOWED_TOOLS_JSON");
      expect(spawnedCommands[0]?.join(" ")).toContain("ordinal_search_content");
      // The value reaches the proxy through `env_vars`, never through argv.
      expect(spawnedCommands[0]?.join(" ")).toContain(
        `mcp_servers.tool_ordinal.env_vars=["${TOOL_ORDINAL_AUTHORIZATION_HEADER_ENV}"]`,
      );
      expect(spawnedCommands[0]?.join(" ")).not.toContain("ordinal-token");
      expect(spawnedCommands[0]?.join(" ")).not.toContain("ordinal_create_post");
      expect(spawnedCommands[0]?.join(" ")).not.toContain("Bearer ordinal-token");
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
      process.env = originalEnv;
    }
  });

  test.each([
    null,
    "thread-existing",
  ] as const)("routes a policy-bearing host %s turn through the confined CLI spawn", async (providerSessionId) => {
    const originalSpawn = Bun.spawn;
    const workspaceRoot = mkdtempSync(join(tmpdir(), "codex-policy-host-"));
    const projectRoot = join(workspaceRoot, "artifacts", "projects", PROJECT_ID);
    const contextRoot = join(workspaceRoot, "artifacts", ".somic-chat-contexts", PROJECT_ID, "chat-a");
    const temporaryRoot = join(
      workspaceRoot,
      "artifacts",
      ".somic-agent-turns",
      "33333333-3333-4333-8333-333333333333",
    );
    const spawned: Array<{ command: string[]; env?: Record<string, string> }> = [];
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(contextRoot, { recursive: true });
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = ((
      command: string[],
      options?: { env?: Record<string, string> },
    ) => {
      spawned.push({ command, env: options?.env });
      return {
        stdout: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
        stderr: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
        exited: Promise.resolve(0),
        kill() {},
      };
    }) as typeof Bun.spawn;
    try {
      const injectedSdk = {
        startThread() {
          throw new Error("SDK fresh path must not run");
        },
        resumeThread() {
          throw new Error("SDK resume path must not run");
        },
      } as unknown as Codex;
      const provider = new CodexProvider({
        codex: injectedSdk,
        codexCommand: "codex-test",
        codexOptions: { apiKey: "studio-key", env: {} },
      });
      const run = provider.run({
        cwd: projectRoot,
        chatContextRoot: contextRoot,
        providerSessionId,
        prompt: "Do it",
        resumeFallbackPrompt: providerSessionId ? "Do it" : undefined,
        abortSignal: new AbortController().signal,
        filesystemPolicy: {
          version: 1,
          kind: "agent_project_and_context_v1",
          projectRoot,
          contextRoot,
          temporaryRoot,
          runtimeReadExecuteRoots: ["/usr"],
          authReadRoots: [],
        },
      });
      for await (const _event of run.events) {
        // drain
      }

      expect(spawned).toHaveLength(1);
      expect(spawned[0]?.command[0]).toBe("/usr/local/bin/somic-fs-confinement");
      expect(spawned[0]?.command.includes("resume")).toBe(Boolean(providerSessionId));
      expect(spawned[0]?.env).toMatchObject({
        HOME: temporaryRoot,
        TMP: temporaryRoot,
        TMPDIR: temporaryRoot,
        TEMP: temporaryRoot,
      });
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  test("launches the bundled Codex CLI with Bun when a confined host turn has no command override", async () => {
    const originalSpawn = Bun.spawn;
    const previousCommand = process.env.CODEX_COMMAND;
    const workspaceRoot = mkdtempSync(join(tmpdir(), "codex-bundled-cli-host-"));
    const projectRoot = join(workspaceRoot, "artifacts", "projects", PROJECT_ID);
    const contextRoot = join(workspaceRoot, "artifacts", ".somic-chat-contexts", PROJECT_ID, "chat-a");
    const temporaryRoot = join(
      workspaceRoot,
      "artifacts",
      ".somic-agent-turns",
      "33333333-3333-4333-8333-333333333333",
    );
    const bundledEntrypoint = "/worker/node_modules/@openai/codex/bin/codex.js";
    const spawnedCommands: string[][] = [];
    const spawnedEnvs: Array<Record<string, string> | undefined> = [];
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(contextRoot, { recursive: true });
    delete process.env.CODEX_COMMAND;
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = ((
      command: string[],
      options?: { env?: Record<string, string> },
    ) => {
      spawnedCommands.push(command);
      spawnedEnvs.push(options?.env);
      return {
        stdout: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
        stderr: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
        exited: Promise.resolve(0),
        kill() {},
      };
    }) as typeof Bun.spawn;
    try {
      const provider = new CodexProvider({
        codexOptions: { apiKey: "studio-key", env: {} },
        resolveCliEntrypoint: () => bundledEntrypoint,
      });
      const run = provider.run({
        cwd: projectRoot,
        chatContextRoot: contextRoot,
        providerSessionId: null,
        prompt: "Do it",
        abortSignal: new AbortController().signal,
        filesystemPolicy: {
          version: 1,
          kind: "agent_project_and_context_v1",
          projectRoot,
          contextRoot,
          temporaryRoot,
          runtimeReadExecuteRoots: ["/usr"],
          authReadRoots: [],
        },
      });
      for await (const _event of run.events) {
        // drain
      }

      const separator = spawnedCommands[0]?.indexOf("--") ?? -1;
      expect(separator).toBeGreaterThan(-1);
      expect(spawnedCommands[0]?.slice(separator + 1, separator + 3)).toEqual([process.execPath, bundledEntrypoint]);
      expect(spawnedEnvs[0]?.CODEX_API_KEY).toBe("studio-key");
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
      if (previousCommand === undefined) delete process.env.CODEX_COMMAND;
      else process.env.CODEX_COMMAND = previousCommand;
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  test("logs bounded redacted diagnostics when a Studio-funded local CLI exits", async () => {
    const originalSpawn = Bun.spawn;
    const diagnostics: Array<{ exit_code: number; cwd: string; model: string; diagnostics: string }> = [];
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = ((_command: string[]) => ({
      stdout: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
      stderr: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("failed with sk-secret-value and Bearer bearer-secret"));
          controller.close();
        },
      }),
      exited: Promise.resolve(1),
      kill() {},
    })) as unknown as typeof Bun.spawn;
    setLocalDiagnosticLoggerForTest((input) => diagnostics.push(input));
    try {
      const provider = new CodexProvider({
        codexCommand: "codex-test",
        codexOptions: { apiKey: "studio-key", env: {} },
        forceCli: true, // can't reach root cause because: existing provider option name for CLI fallback tests.
      });
      const run = provider.run({
        cwd: WORK_ROOT,
        providerSessionId: null,
        prompt: "Do it",
        model: "gpt-5.6-luna",
        abortSignal: new AbortController().signal,
      });
      await expect(async () => {
        for await (const _event of run.events) {
          // drain
        }
      }).toThrow("codex CLI exited 1");
      expect(diagnostics).toEqual([
        {
          exit_code: 1,
          cwd: WORK_ROOT,
          model: "gpt-5.6-luna",
          diagnostics: "failed with [REDACTED_SK] and Bearer [REDACTED]",
        },
      ]);
    } finally {
      setLocalDiagnosticLoggerForTest(null);
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  });

  test("a personal quota failure reports only its own error, not the later CLI exit", async () => {
    const originalSpawn = Bun.spawn;
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = ((_command: string[]) => ({
      stdout: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              `${JSON.stringify({ type: "turn.failed", error: { message: "429 quota exhausted" } })}\n`,
            ),
          );
          controller.close();
        },
      }),
      stderr: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("synthetic unclassified exit"));
          controller.close();
        },
      }),
      exited: Promise.resolve(1),
      kill() {},
    })) as unknown as typeof Bun.spawn;
    try {
      const provider = new CodexProvider({
        codexCommand: "codex-test",
        codexOptions: { env: {} },
        forceCli: true,
      });
      const run = provider.run({
        cwd: WORK_ROOT,
        providerSessionId: null,
        prompt: "Do it",
        model: "gpt-5.6-terra",
        abortSignal: new AbortController().signal,
        providerAuth: {
          source: "user_subscription",
          provider: "codex",
          providerEnv: { CODEX_HOME: `${WORK_ROOT}/.codex-home` },
          redactionValues: [],
        },
      });
      const events = [];
      let thrown: unknown;
      try {
        for await (const event of run.events) events.push(event);
      } catch (error) {
        thrown = error;
      }

      expect(events).toEqual([
        expect.objectContaining({ type: "session.error", message: "429 quota exhausted", recoverable: false }),
      ]);
      expect(thrown).toBeUndefined();
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  });

  test("host personal interrupt escalates a TERM-resistant CLI to KILL and joins exit", async () => {
    const originalSpawn = Bun.spawn;
    const spawned = deferred<void>();
    const exited = deferred<number>();
    const killSignals: string[] = [];
    let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
    let stderrController!: ReadableStreamDefaultController<Uint8Array>;
    let streamsClosed = false;
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = ((_command: string[]) => {
      const stdout = new ReadableStream<Uint8Array>({
        start(controller) {
          stdoutController = controller;
        },
      });
      const stderr = new ReadableStream<Uint8Array>({
        start(controller) {
          stderrController = controller;
        },
      });
      spawned.resolve();
      return {
        stdout,
        stderr,
        exited: exited.promise,
        kill(signal = "SIGTERM") {
          killSignals.push(String(signal));
          if (signal === "SIGKILL" && !streamsClosed) {
            streamsClosed = true;
            stdoutController.close();
            stderrController.close();
            exited.resolve(137);
          }
        },
      };
    }) as unknown as typeof Bun.spawn;

    try {
      const provider = new CodexProvider({ codexCommand: "codex-test", codexOptions: { env: {} } });
      const result = provider.run({
        cwd: WORK_ROOT,
        providerSessionId: null,
        prompt: "Do it",
        abortSignal: new AbortController().signal,
        providerAuth: {
          source: "user_subscription",
          provider: "codex",
          providerEnv: { CODEX_HOME: `${WORK_ROOT}/.codex-home` },
          redactionValues: [],
        },
      });
      let eventsSettled = false;
      const collecting = (async () => {
        for await (const _event of result.events) {
          // A silent fake child emits no events.
        }
        eventsSettled = true;
      })();
      await spawned.promise;

      let interruptSettled = false;
      const interrupting = Promise.all([result.interrupt(), result.interrupt()]).then(() => {
        interruptSettled = true;
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));

      expect(killSignals).toEqual(["SIGTERM"]);
      expect(interruptSettled).toBe(false);
      expect(eventsSettled).toBe(false);

      await interrupting;
      await collecting;
      expect(killSignals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(interruptSettled).toBe(true);
      expect(eventsSettled).toBe(true);
    } finally {
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  });

  test("passes the resolved sandbox mode to CLI fallback args", () => {
    expect(codexCliArgs({ cwd: WORK_ROOT, sandboxMode: "danger-full-access", prompt: "Do it" })).toEqual([
      "--cd",
      WORK_ROOT,
      "--sandbox",
      "danger-full-access",
      "--ask-for-approval",
      "never",
      "exec",
      "--json",
      "--ignore-user-config",
      "--ignore-rules",
      "--skip-git-repo-check",
      "-c",
      "features.plugins=false",
      "-c",
      "skills.bundled.enabled=false",
      "-c",
      'model_reasoning_summary="detailed"',
      "Do it",
    ]);
  });

  test("preserves an explicit SDK apiKey over env aliases", () => {
    expect(normalizeCodexOptions({ apiKey: "explicit-key", env: { OPENAI_API_KEY: "openai-key" } }).apiKey).toBe(
      "explicit-key",
    );
  });

  test("isolates the SDK API path from global Codex user config", () => {
    expect(
      codexOptionsForWorkspace(
        { apiKey: "explicit-key", env: { OPENAI_API_KEY: "openai-key", CODEX_HOME: "/Users/example/.codex" } },
        WORK_ROOT,
      ),
    ).toMatchObject({
      apiKey: "explicit-key",
      env: {
        OPENAI_API_KEY: "openai-key",
        CODEX_HOME: `${WORK_ROOT}/.somic-provider-state/codex`,
      },
    });
  });

  test("uses the chat context for host SDK state without changing the project cwd", () => {
    mkdirSync(CHAT_CONTEXT_ROOT, { recursive: true });
    try {
      expect(
        codexOptionsForWorkspace(
          { apiKey: "explicit-key", env: { OPENAI_API_KEY: "openai-key" } },
          PROJECT_ROOT,
          CHAT_CONTEXT_ROOT,
        ),
      ).toMatchObject({
        apiKey: "explicit-key",
        env: {
          OPENAI_API_KEY: "openai-key",
          CODEX_HOME: `${CHAT_CONTEXT_ROOT}/.codex`,
        },
      });
    } finally {
      rmSync(CHAT_CONTEXT_ROOT, { recursive: true, force: true });
    }
  });
});

describe("codex host CLI — custom proxy", () => {
  test("spawns the CLI with the proxy provider block, the proxy token in env only, and redacted diagnostics", async () => {
    const originalSpawn = Bun.spawn;
    const spawns: Array<{ command: string[]; env: Record<string, string> }> = [];
    const diagnostics: Array<{ diagnostics: string }> = [];
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = ((
      command: string[],
      options: { env: Record<string, string> },
    ) => {
      spawns.push({ command, env: options.env });
      return {
        stdout: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
        stderr: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode("proxy refused token lb-fake-proxy-value-9f3 (bare, no Bearer)"),
            );
            controller.close();
          },
        }),
        exited: Promise.resolve(1),
        kill() {},
      };
    }) as unknown as typeof Bun.spawn;
    setLocalDiagnosticLoggerForTest((input) => diagnostics.push(input));
    try {
      const provider = new CodexProvider({
        codexCommand: "codex-test",
        codexOptions: { apiKey: "studio-key", env: { OPENAI_API_KEY: "sk-platform-key", PATH: "/usr/bin" } },
      });
      const run = provider.run({
        cwd: WORK_ROOT,
        providerSessionId: null,
        prompt: "Do it",
        model: "gpt-5.6-luna",
        abortSignal: new AbortController().signal,
        providerAuth: {
          source: "custom_proxy",
          provider: "codex",
          baseUrl: "https://proxy.example.com",
          token: "lb-fake-proxy-value-9f3",
          redactionValues: ["lb-fake-proxy-value-9f3"],
        },
      });
      let thrown = "";
      try {
        for await (const _event of run.events) {
          // drain
        }
      } catch (error) {
        thrown = String(error);
      }
      expect(thrown).toContain("codex CLI exited 1");
      expect(thrown).not.toContain("lb-fake-proxy-value-9f3");
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]?.diagnostics).toContain("[REDACTED]");
      expect(diagnostics[0]?.diagnostics).not.toContain("lb-fake-proxy-value-9f3");
      const spawn = spawns[0];
      expect(spawn).toBeDefined();
      const argv = spawn?.command.join(" ") ?? "";
      expect(argv).toContain('model_provider="custom_proxy"');
      expect(argv).toContain('model_providers.custom_proxy.base_url="https://proxy.example.com/v1"');
      expect(argv).not.toContain("lb-fake-proxy-value-9f3");
      expect(spawn?.env.OPENAI_API_KEY).toBe("lb-fake-proxy-value-9f3");
      expect(spawn?.env.CODEX_API_KEY).toBeUndefined();
      expect(spawn?.env.OPENAI_BASE_URL).toBeUndefined();
      expect(Object.values(spawn?.env ?? {})).not.toContain("sk-platform-key");
      expect(Object.values(spawn?.env ?? {})).not.toContain("studio-key");
    } finally {
      setLocalDiagnosticLoggerForTest(null);
      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
    }
  });
});

describe("Codex with an OpenAI key saved in Settings", () => {
  function withoutEnvKeys<T>(fn: () => T): T {
    const originalEnv = { ...process.env };
    delete process.env.CODEX_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    try {
      return fn();
    } finally {
      replaceStoredServerProviderKeys({});
      process.env = originalEnv;
    }
  }

  test("the default options carry the stored OpenAI key, and no other provider's key", () => {
    withoutEnvKeys(() => {
      replaceStoredServerProviderKeys({
        anthropic: "stored-anthropic-synthetic",
        openai: "stored-openai-synthetic",
        openrouter: "stored-openrouter-synthetic",
      });
      const options = normalizeCodexOptions(undefined);
      expect(options.apiKey).toBe("stored-openai-synthetic");
      expect(options.env?.OPENAI_API_KEY).toBe("stored-openai-synthetic");
      expect(options.env?.ANTHROPIC_API_KEY).toBeUndefined();
      expect(options.env?.OPENROUTER_API_KEY).toBeUndefined();
    });
  });

  test("a provider built at boot without a key runs once a key is saved, with no restart", () => {
    withoutEnvKeys(() => {
      const codex = {
        startThread() {
          return { runStreamed: async () => ({ events: (async function* () {})() }) };
        },
      } as unknown as Codex;
      const provider = new CodexProvider({ codex });
      const run = () =>
        provider.run({
          cwd: WORK_ROOT,
          providerSessionId: null,
          prompt: "Do it",
          abortSignal: new AbortController().signal,
        });
      expect(run).toThrow(codexAccessErrorMessage());
      setStoredServerProviderKey("openai", "stored-openai-synthetic");
      expect(run).not.toThrow();
    });
  });

  test("a personal-plan CLI env drops the stored key exactly like the env key", () => {
    withoutEnvKeys(() => {
      setStoredServerProviderKey("openai", "stored-openai-synthetic");
      const workspaceEnv = codexOptionsForWorkspace(normalizeCodexOptions(undefined), WORK_ROOT).env ?? {};
      expect(workspaceEnv.OPENAI_API_KEY).toBe("stored-openai-synthetic");
      const personal = agentProcessEnvForAuth(workspaceEnv, "codex", {
        source: "user_subscription",
        provider: "codex",
        providerEnv: { CODEX_HOME: join(WORK_ROOT, ".codex-personal") },
        redactionValues: [],
      });
      expect(personal.OPENAI_API_KEY).toBeUndefined();
      expect(personal.CODEX_API_KEY).toBeUndefined();
    });
  });
});
