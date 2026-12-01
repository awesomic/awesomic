import { afterEach, describe, expect, mock, test } from "bun:test";

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
} as Storage;

const {
  devServerRequestOptions,
  getAgentDevServerStatus,
  startAgentDevServer,
  updateAgentDevServerCommand,
  updateAgentDevServerConfig,
} = await import("../agent-dev-server");

function response(overrides: Record<string, unknown> = {}) {
  return {
    dev_server: {
      session_id: "session-1",
      state: "running",
      config: {
        install_command: null,
        setup_commands: [{ name: "migrate", command: "php artisan migrate --force" }],
        dev_command: "bun run dev",
        services: [
          {
            name: "mysql",
            start_command: "docker compose up -d mysql",
            ready_command: "docker compose exec -T mysql mysqladmin ping",
            stop_command: "docker compose stop mysql",
          },
        ],
        verify_commands: [{ name: "smoke", command: "curl -fsS $SOMIC_DEV_SERVER_URL" }],
        port: 5123,
        host: "127.0.0.1",
        health_path: "/",
        preview_path: "/app",
        url: "http://127.0.0.1:5123/app",
      },
      command: "bun run dev",
      install_command: null,
      dev_server_process_id: "cmd-1",
      phase_results: [
        {
          kind: "setup",
          name: "migrate",
          state: "passed",
          started_at: "2026-06-02T10:00:00.000Z",
          finished_at: "2026-06-02T10:00:01.000Z",
          exit_code: 0,
        },
      ],
      cwd_path: "/tmp/session",
      url: "http://127.0.0.1:5123/app",
      started_at: "2026-06-02T10:00:00.000Z",
      exited_at: null,
      exit_code: null,
      signal_code: null,
      logs: [{ stream: "system", text: "Started", ts: "2026-06-02T10:00:00.000Z" }],
      ...overrides,
    },
  };
}

describe("agent-dev-server API", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("parses dev-server status through case conversion", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(response()) } as Response),
    ) as unknown as typeof fetch;

    const status = await getAgentDevServerStatus("session-1");

    expect(status.sessionId).toBe("session-1");
    expect(status.config.previewPath).toBe("/app");
    expect(status.config.setupCommands[0]?.name).toBe("migrate");
    expect(status.config.services[0]?.name).toBe("mysql");
    expect(status.config.verifyCommands[0]?.name).toBe("smoke");
    expect(status.phaseResults[0]).toMatchObject({ kind: "setup", name: "migrate", state: "passed" });
    expect(status.logs[0]?.stream).toBe("system");
    expect(status.devServerProcessId).toBe("cmd-1");
    // Fixture omits public_url (an older worker) — must parse as absent, not fail.
    expect(status.publicUrl ?? null).toBeNull();
  });

  test("parses the app's public domain URL and lifecycle state when the worker sends them", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(response({ public_url: "https://current.example.test/", public_state: "live" })),
      } as Response),
    ) as unknown as typeof fetch;

    const status = await getAgentDevServerStatus("session-1");

    expect(status.publicUrl).toBe("https://current.example.test/");
    expect(status.publicState).toBe("live");
  });

  test("POSTs start to the session dev-server route", async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(response()) } as Response);
    }) as unknown as typeof fetch;

    const result = await startAgentDevServer("session-1");

    expect(calls[0]).toMatchObject({
      url: expect.stringContaining("/agent/sessions/session-1/dev-server/start"),
      method: "POST",
    });
    expect(result.startFailed).toBe(false);
    expect(result.error).toBeNull();
    expect(result.devServer.sessionId).toBe("session-1");
  });

  test("a failed start still delivers the retained status and logs", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            ...response({
              state: "exited",
              logs: [{ stream: "stderr", text: "error: lockfile had changes", ts: "2026-07-02T10:00:02.000Z" }],
            }),
            start_failed: true,
            code: "DEV_SERVER_START_FAILED",
            error: "Command failed with code 1: bun install",
          }),
      } as Response),
    ) as unknown as typeof fetch;

    const result = await startAgentDevServer("session-1");

    expect(result.startFailed).toBe(true);
    expect(result.error).toBe("Command failed with code 1: bun install");
    expect(result.devServer.state).toBe("exited");
    expect(result.devServer.logs[0]?.text).toBe("error: lockfile had changes");
  });

  test("lets the producer settle Start/Stop and leaves reads on the default deadline", () => {
    // The worker owns the full lifecycle contract. The browser must not abort
    // at a guessed threshold while the same server operation keeps running.
    expect(devServerRequestOptions("/start", "POST")).toEqual({
      retry: false,
      timeout: 0,
    });
    expect(devServerRequestOptions("/stop", "POST")).toEqual({
      retry: false,
      timeout: 0,
    });
    expect(devServerRequestOptions("", "GET")).toEqual({});
    expect(devServerRequestOptions("/config", "PUT")).toEqual({ retry: false });
  });

  test("does not retry a mutating Start after a retriable server failure", async () => {
    let calls = 0;
    globalThis.fetch = mock(() => {
      calls++;
      return Promise.resolve({
        ok: false,
        status: 503,
        json: () => Promise.resolve({ error: "RuntimeNotReady", message: "sandbox is stopping" }),
      } as Response);
    }) as unknown as typeof fetch;

    await expect(startAgentDevServer("session-1")).rejects.toThrow(/sandbox is stopping/);
    expect(calls).toBe(1);
  });

  test("PUTs the install command (with the run command for old-worker compat)", async () => {
    const calls: Array<{ body?: unknown }> = [];
    globalThis.fetch = mock((_url: string, init?: RequestInit) => {
      calls.push({ body: init?.body });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve(response({ config: { ...response().dev_server.config, install_command: "npm ci" } })),
      } as Response);
    }) as unknown as typeof fetch;

    const status = await updateAgentDevServerConfig("session-1", {
      devCommand: "bun run dev",
      installCommand: "npm ci",
    });

    expect(JSON.parse(String(calls[0]?.body))).toEqual({ dev_command: "bun run dev", install_command: "npm ci" });
    expect(status.config.installCommand).toBe("npm ci");
  });

  test("PUTs the run command to the dev-server config route with a snake_case body", async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, body: init?.body });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(response({ config: { ...response().dev_server.config, dev_command: "bun x" } })),
      } as Response);
    }) as unknown as typeof fetch;

    const status = await updateAgentDevServerCommand("session-1", "bun x");

    expect(calls[0]).toMatchObject({
      url: expect.stringContaining("/agent/sessions/session-1/dev-server/config"),
      method: "PUT",
    });
    expect(JSON.parse(String(calls[0]?.body))).toEqual({ dev_command: "bun x" });
    expect(status.config.devCommand).toBe("bun x");
  });

  test("surfaces a rejected command as an error", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve({
        ok: false,
        status: 400,
        json: () =>
          Promise.resolve({ error: "ValidationError", message: "dev_command must be a single-line shell command" }),
      } as Response),
    ) as unknown as typeof fetch;

    await expect(updateAgentDevServerCommand("session-1", "bad\ncommand")).rejects.toThrow(/single-line/);
  });

  test("throws on schema mismatch", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ dev_server: { state: "running" } }),
      } as Response),
    ) as unknown as typeof fetch;

    await expect(getAgentDevServerStatus("session-1")).rejects.toThrow(/schema mismatch/);
  });
});
