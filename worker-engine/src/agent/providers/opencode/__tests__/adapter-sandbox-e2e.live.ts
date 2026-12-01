/**
 * In-sandbox OpenCode smoke — runs the REAL local `opencode` CLI through the
 * adapter's sandbox path (a local-exec SandboxHandle) against a broker-shaped
 * mock endpoint, proving the full contract end-to-end without cloud creds:
 * spawn via handle → OPENCODE_CONFIG_CONTENT baseURL override → Bearer =
 * per-sandbox token → `--format json` stream → normalized events.
 *
 * Manual: bun test ./src/agent/providers/opencode/__tests__/adapter-sandbox-e2e.live.ts
 * Requires `opencode` (the pinned major) on PATH; no credentials are read.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DetachedCommand, SandboxHandle } from "../../../../sandbox/backend.ts";
import type { NormalizedEvent } from "../../normalized-event.ts";
import { OpenCodeProvider } from "../adapter.ts";

function localExecHandle(): SandboxHandle {
  return {
    name: "local-e2e",
    workspaceRoot: "/",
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
    async runCommandDetached(
      cmd: string,
      args: string[],
      opts: { cwd?: string; env?: Record<string, string> } = {},
    ): Promise<DetachedCommand> {
      const proc = Bun.spawn([cmd, ...args], {
        cwd: opts.cwd,
        // Same merge the noop backend does: base process env + sandbox overlay.
        env: { ...process.env, ...opts.env },
        stdout: "pipe",
        stderr: "pipe",
      });
      return {
        cmdId: "local",
        async *logs() {
          const decoder = new TextDecoder();
          const readAll = async (stream: ReadableStream<Uint8Array>) => {
            const chunks: string[] = [];
            const reader = stream.getReader();
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              chunks.push(decoder.decode(value, { stream: true }));
            }
            return chunks.join("");
          };
          const [out, err] = await Promise.all([
            readAll(proc.stdout),
            proc.stderr instanceof ReadableStream ? readAll(proc.stderr) : Promise.resolve(""),
          ]);
          if (out) yield { stream: "stdout" as const, data: out };
          if (err) yield { stream: "stderr" as const, data: err };
        },
        async wait() {
          return { exitCode: await proc.exited };
        },
        async kill() {
          proc.kill();
        },
      };
    },
    async stop() {},
    async destroy() {},
    async extendTimeout() {},
    getActiveCpuUsageMs() {
      return null;
    },
  };
}

describe("opencode sandbox adapter — live local CLI e2e (gated)", () => {
  const requests: Array<{ path: string; auth: string; model: string; reasoningEffort: string }> = [];
  let server: ReturnType<typeof Bun.serve> | null = null;
  let workDir = "";
  let xdgDir = "";
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), "oc-e2e-ws-"));
    xdgDir = mkdtempSync(join(tmpdir(), "oc-e2e-xdg-"));
    server = Bun.serve({
      port: 0,
      idleTimeout: 60,
      async fetch(req) {
        const url = new URL(req.url);
        let model = "";
        let reasoningEffort = "";
        try {
          const body = (await req.json()) as { model?: string; reasoning?: { effort?: string } };
          model = body.model ?? "";
          reasoningEffort = body.reasoning?.effort ?? "";
        } catch {}
        requests.push({ path: url.pathname, auth: req.headers.get("authorization") ?? "", model, reasoningEffort });
        const chunk = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
        const sse =
          chunk({
            id: "gen-1",
            object: "chat.completion.chunk",
            created: 1,
            model,
            choices: [{ index: 0, delta: { role: "assistant", content: "SANDBOX_OK" }, finish_reason: null }],
          }) +
          chunk({
            id: "gen-1",
            object: "chat.completion.chunk",
            created: 1,
            model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }) +
          "data: [DONE]\n\n";
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      },
    });
    for (const key of [
      "SANDBOX_PROXY_PUBLIC_BASE_URL",
      "XDG_DATA_HOME",
      "XDG_CONFIG_HOME",
      "XDG_CACHE_HOME",
      "XDG_STATE_HOME",
    ]) {
      savedEnv[key] = process.env[key];
    }
    process.env.SANDBOX_PROXY_PUBLIC_BASE_URL = `http://127.0.0.1:${server.port}`;
    // Isolate the CLI from any developer auth/config on this machine.
    process.env.XDG_DATA_HOME = join(xdgDir, "data");
    process.env.XDG_CONFIG_HOME = join(xdgDir, "config");
    process.env.XDG_CACHE_HOME = join(xdgDir, "cache");
    process.env.XDG_STATE_HOME = join(xdgDir, "state");
  });

  afterAll(() => {
    server?.stop(true);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(workDir, { recursive: true, force: true });
    rmSync(xdgDir, { recursive: true, force: true });
  });

  test("real CLI turn completes through the broker-shaped endpoint with the sandbox token", async () => {
    const provider = new OpenCodeProvider({ env: {} });
    const result = provider.run({
      cwd: workDir,
      prompt: "Reply with exactly: SANDBOX_OK",
      providerSessionId: null,
      abortSignal: new AbortController().signal,
      sandbox: localExecHandle(),
      sandboxProxyToken: "sbx_e2e_token",
      sandboxProxyTokens: {
        llmOpenai: "sbx_e2e_token",
        llmAnthropic: "sbx_e2e_token",
        llmCursor: "sbx_e2e_token",
        llmOpenrouter: "sbx_e2e_openrouter_llm",
        openrouterImage: "sbx_e2e_openrouter_image",
        templatesRag: "sbx_e2e_token",
        videoStudio: "sbx_e2e_token",
        appRuntime: "sbx_e2e_token",
      },
    });
    const events: NormalizedEvent[] = [];
    for await (const event of result.events) events.push(event);

    // The CLI hit ONLY the brokered path with the per-sandbox token.
    expect(requests.length).toBeGreaterThan(0);
    for (const req of requests) {
      expect(req.path).toBe("/proxy/llm-openrouter/api/v1/chat/completions");
      expect(req.auth).toBe("Bearer sbx_e2e_openrouter_llm");
    }
    expect(requests.some((r) => r.model === "z-ai/glm-5.2")).toBe(true);

    const types = events.map((e) => e.type);
    expect(types[0]).toBe("session.started");
    // Captured fresh session id announced from the part stream.
    expect(events.some((e) => e.type === "session.started" && Boolean(e.providerSessionId))).toBe(true);
    expect(events.some((e) => e.type === "message" && (e as { text: string }).text.includes("SANDBOX_OK"))).toBe(true);
    expect(types.at(-1)).toBe("session.completed");
  }, 120_000);

  test("real CLI routes Kimi K3 through the broker with Studio's fixed max effort", async () => {
    const requestStart = requests.length;
    const provider = new OpenCodeProvider({ env: {} });
    const result = provider.run({
      cwd: workDir,
      prompt: "Reply with exactly: SANDBOX_OK",
      providerSessionId: null,
      abortSignal: new AbortController().signal,
      sandbox: localExecHandle(),
      sandboxProxyToken: "sbx_kimi_e2e_token",
      sandboxProxyTokens: {
        llmOpenai: "sbx_kimi_e2e_token",
        llmAnthropic: "sbx_kimi_e2e_token",
        llmCursor: "sbx_kimi_e2e_token",
        llmOpenrouter: "sbx_kimi_e2e_openrouter_llm",
        openrouterImage: "sbx_kimi_e2e_openrouter_image",
        templatesRag: "sbx_kimi_e2e_token",
        videoStudio: "sbx_kimi_e2e_token",
        appRuntime: "sbx_kimi_e2e_token",
      },
      model: "moonshotai/kimi-k3",
      reasoningEffort: "low",
    });
    const events: NormalizedEvent[] = [];
    for await (const event of result.events) events.push(event);

    const kimiRequests = requests.slice(requestStart);
    expect(kimiRequests.length).toBeGreaterThan(0);
    for (const req of kimiRequests) {
      expect(req.path).toBe("/proxy/llm-openrouter/api/v1/chat/completions");
      expect(req.auth).toBe("Bearer sbx_kimi_e2e_openrouter_llm");
    }
    // OpenCode can make auxiliary title/summary requests with its own small
    // model. The actual agent request must still preserve Kimi + fixed Max.
    const kimiAgentRequest = kimiRequests.find((req) => req.model === "moonshotai/kimi-k3");
    expect(kimiAgentRequest).toBeDefined();
    expect(kimiAgentRequest?.reasoningEffort).toBe("max");
    expect(events[0]).toMatchObject({ type: "session.started", model: "moonshotai/kimi-k3" });
    expect(events.at(-1)).toMatchObject({ type: "session.completed", model: "moonshotai/kimi-k3" });
  }, 120_000);
});
