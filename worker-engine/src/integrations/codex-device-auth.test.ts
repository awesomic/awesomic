import { describe, expect, test } from "bun:test";
import { access, chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withClaudeSubscriptionHostLease } from "./claude-subscription-validation.ts";
import {
  assertCodexDeviceAuthRootStat,
  buildCodexDeviceAuthEnv,
  CODEX_DEVICE_AUTH_HOME_PREFIX,
  CODEX_DEVICE_AUTH_ROOT,
  CodexDeviceAuthRefusal,
  createCodexDeviceAuthManager,
  parseCodexDeviceLoginResponse,
  withCodexAppServerTimeout,
} from "./codex-device-auth.ts";

function testAuthJson() {
  const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: `${encoded({ alg: "RS256" })}.${encoded({
        iss: "https://auth.openai.com",
        "https://api.openai.com/auth": { chatgpt_account_id: "acct-test" },
      })}.c2lnbmF0dXJl`,
      access_token: "synthetic-access-token",
      refresh_token: "synthetic-refresh-token",
      account_id: "acct-test",
    },
    last_refresh: "2026-07-26T00:00:00Z",
  };
}

function fakeAppServer(options: { stuckOnExit?: boolean; noResponses?: boolean; failCancelFlush?: boolean } = {}) {
  let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
  let resolveExit!: (code: number) => void;
  let closed = false;
  const encoder = new TextEncoder();
  const writes: Array<Record<string, unknown>> = [];
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      stdoutController = controller;
    },
  });
  const exited = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  const emit = (message: unknown) => {
    stdoutController.enqueue(encoder.encode(`${JSON.stringify(message)}\n`));
  };
  const process = {
    stdin: {
      write(data: string) {
        for (const line of data.trim().split("\n")) {
          if (!line) continue;
          const message = JSON.parse(line) as Record<string, unknown>;
          writes.push(message);
          if (!options.noResponses && message.method === "initialize") emit({ id: message.id, result: {} });
          if (!options.noResponses && message.method === "account/login/start") {
            emit({
              id: message.id,
              result: {
                type: "chatgptDeviceCode",
                loginId: "provider-login-id",
                verificationUrl: "https://auth.openai.com/device",
                userCode: "AAAA-BBBB",
              },
            });
          }
        }
        return data.length;
      },
      async flush() {
        if (options.failCancelFlush && writes.some((message) => message.method === "account/login/cancel")) {
          throw new Error("synthetic cancel RPC failure");
        }
      },
      end() {},
    },
    stdout,
    stderr: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    }),
    exited,
    kill() {
      if (options.stuckOnExit) return;
      if (closed) return;
      closed = true;
      stdoutController.close();
      resolveExit(0);
    },
  };
  const crash = () => {
    if (closed) return;
    closed = true;
    stdoutController.close();
    resolveExit(1);
  };
  return { crash, emit, process, writes };
}

/**
 * Cleanup runs in the background, so "the auth home is gone" is a condition to
 * wait for, not something a fixed sleep can guarantee. A 30ms sleep was enough
 * on a laptop and not on the CI runner, where this failed while the cleanup was
 * simply still in flight.
 */
async function expectRemoved(path: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await access(path);
    } catch {
      return;
    }
    if (Date.now() >= deadline) throw new Error(`${path} still exists after ${timeoutMs}ms`);
    await Bun.sleep(5);
  }
}

/**
 * Wait for a background condition instead of for a duration.
 *
 * The residue retry and expiry loops here run detached from the call that
 * triggers them, so a test that sleeps a flat number of milliseconds and then
 * asserts how many attempts landed is racing the machine rather than the code:
 * it passes on a laptop and fails on a loaded runner for a reason no diff
 * touched. Same shape as `expectRemoved` above — poll, with a deadline that is
 * generous because the deadline is only ever reached when the assertion was
 * going to fail anyway.
 */
async function waitUntil(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`condition not met within ${timeoutMs}ms`);
    await Bun.sleep(5);
  }
}

describe("Codex app-server device auth boundary", () => {
  test("two managers creating the same new auth root at once both start", async () => {
    // Every createServer builds a manager; two in one process (or two workers
    // sharing /tmp) race lstat-then-mkdir on the same fresh root.
    const parent = await mkdtemp(join(tmpdir(), "codex-auth-root-race-"));
    const authRoot = join(parent, "root");
    const makeManager = () =>
      createCodexDeviceAuthManager({
        authRoot,
        acquireHostLease: async () => ({ async release() {} }),
        spawn: () => fakeAppServer().process,
        lifecycle: {
          async completed() {},
          async failed() {},
        },
        async onComplete() {},
      });
    try {
      const managers = [makeManager(), makeManager()];
      await expect(Promise.all(managers.map((manager) => manager.startupSweep))).resolves.toEqual([
        undefined,
        undefined,
      ]);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  test("uses a dedicated device-flow root instead of the materialized host-turn root", () => {
    expect(CODEX_DEVICE_AUTH_ROOT).not.toBe(join(tmpdir(), "awesomic-provider-auth"));
    expect(CODEX_DEVICE_AUTH_ROOT).toBe(join(tmpdir(), "awesomic-provider-device-auth"));
  });

  test("default launch is independent from the worker PATH", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
    const fake = fakeAppServer();
    let spawnedCommand: string[] = [];
    let resolutionCalls = 0;
    const previousCommand = process.env.CODEX_COMMAND;
    delete process.env.CODEX_COMMAND;
    const manager = createCodexDeviceAuthManager({
      authRoot,
      resolveCliEntrypoint: () => {
        resolutionCalls += 1;
        return "/worker/node_modules/@openai/codex/bin/codex.js";
      },
      spawn: (command) => {
        spawnedCommand = command;
        return fake.process;
      },
      lifecycle: {
        async completed() {},
        async failed() {},
      },
      async onComplete() {},
    });
    try {
      const started = await manager.start({
        flowId: "00000000-0000-4000-8000-000000000025",
        userId: "00000000-0000-4000-8000-000000000001",
        label: "Codex",
        riskAckVersion: 2,
        reconnectAccountId: null,
      });
      expect(resolutionCalls).toBe(1);
      expect(spawnedCommand[0]).toBe(process.execPath);
      expect(spawnedCommand[1]).toEndWith("/@openai/codex/bin/codex.js");
      expect(spawnedCommand.slice(2)).toEqual(["app-server", "--stdio"]);
      await manager.cancel(started.flowId);
    } finally {
      if (previousCommand === undefined) delete process.env.CODEX_COMMAND;
      else process.env.CODEX_COMMAND = previousCommand;
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("override bypasses lazy CLI resolution and resolution failure stays device-flow scoped", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
    let resolutionCalls = 0;
    const resolveCliEntrypoint = () => {
      resolutionCalls += 1;
      throw new Error("synthetic missing CLI");
    };
    const overrideFake = fakeAppServer();
    let overrideCommand: string[] = [];
    const overrideManager = createCodexDeviceAuthManager({
      authRoot,
      command: "/opt/codex",
      resolveCliEntrypoint,
      spawn: (command) => {
        overrideCommand = command;
        return overrideFake.process;
      },
      lifecycle: {
        async completed() {},
        async failed() {},
      },
      async onComplete() {},
    });
    try {
      const started = await overrideManager.start({
        flowId: "00000000-0000-4000-8000-000000000024",
        userId: "00000000-0000-4000-8000-000000000001",
        label: "Codex",
        riskAckVersion: 2,
        reconnectAccountId: null,
      });
      expect(resolutionCalls).toBe(0);
      expect(overrideCommand).toEqual(["/opt/codex", "app-server", "--stdio"]);
      await overrideManager.cancel(started.flowId);

      const missingManager = createCodexDeviceAuthManager({
        authRoot,
        resolveCliEntrypoint,
        spawn: () => {
          throw new Error("spawn must not be reached");
        },
        lifecycle: {
          async completed() {},
          async failed() {},
        },
        async onComplete() {},
      });
      await expect(
        missingManager.start({
          flowId: "00000000-0000-4000-8000-000000000023",
          userId: "00000000-0000-4000-8000-000000000001",
          label: "Codex",
          riskAckVersion: 2,
          reconnectAccountId: null,
        }),
      ).rejects.toThrow("Codex device sign-in is unavailable");
      expect(resolutionCalls).toBe(1);
      expect(await readdir(authRoot)).toEqual([]);
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("the shared host-provider lease excludes Claude validation for the full interactive flow", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
    const fake = fakeAppServer();
    let held = false;
    const waiters: Array<() => void> = [];
    let acquisitions = 0;
    let releases = 0;
    const acquireHostLease = async () => {
      while (held) await new Promise<void>((resolve) => waiters.push(resolve));
      held = true;
      acquisitions += 1;
      let released = false;
      return {
        async release() {
          if (released) return;
          released = true;
          releases += 1;
          held = false;
          waiters.shift()?.();
        },
      };
    };
    const manager = createCodexDeviceAuthManager({
      authRoot,
      acquireHostLease,
      spawn: () => fake.process,
      lifecycle: {
        async completed() {},
        async failed() {},
      },
      async onComplete() {},
    });
    try {
      await manager.startupSweep;
      expect({ acquisitions, releases }).toEqual({ acquisitions: 0, releases: 0 });
      const started = await manager.start({
        flowId: "00000000-0000-4000-8000-000000000026",
        userId: "00000000-0000-4000-8000-000000000001",
        label: "Codex",
        riskAckVersion: 2,
        reconnectAccountId: null,
      });
      expect({ acquisitions, releases, held }).toEqual({ acquisitions: 1, releases: 0, held: true });

      let claudeValidationStarted = false;
      const validateClaude = withClaudeSubscriptionHostLease(async () => {
        claudeValidationStarted = true;
        return true;
      }, acquireHostLease);
      const concurrentClaudeValidation = validateClaude({ setup_token: "synthetic-claude-token" });
      await Bun.sleep(10);
      expect(claudeValidationStarted).toBeFalse();
      expect(manager.has(started.flowId)).toBeTrue();

      await manager.cancel(started.flowId);
      await withCodexAppServerTimeout(concurrentClaudeValidation, 500);
      expect(claudeValidationStarted).toBeTrue();
      expect({ acquisitions, releases, held }).toEqual({ acquisitions: 2, releases: 2, held: false });
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("rejects a symlinked auth root before spawning or creating an auth home", async () => {
    const parent = await mkdtemp(join(tmpdir(), "codex-device-root-parent-"));
    const target = join(parent, "attacker-visible");
    const authRoot = join(parent, "auth-root");
    await mkdir(target, { mode: 0o700 });
    await symlink(target, authRoot);
    let spawnCalls = 0;
    const manager = createCodexDeviceAuthManager({
      authRoot,
      spawn: () => {
        spawnCalls += 1;
        return fakeAppServer().process;
      },
      lifecycle: {
        async completed() {},
        async failed() {},
      },
      async onComplete() {},
    });
    try {
      await expect(manager.startupSweep).rejects.toThrow("Codex device auth root is unsafe");
      await expect(
        manager.start({
          flowId: "00000000-0000-4000-8000-000000000029",
          userId: "00000000-0000-4000-8000-000000000001",
          label: "Codex",
          riskAckVersion: 2,
          reconnectAccountId: null,
        }),
      ).rejects.toThrow("Codex device sign-in is unavailable");
      expect(spawnCalls).toBe(0);
      expect(await readdir(target)).toEqual([]);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  test("rejects a wrong-mode auth root before spawning or creating an auth home", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-unsafe-mode-"));
    await chmod(authRoot, 0o755);
    let spawnCalls = 0;
    const manager = createCodexDeviceAuthManager({
      authRoot,
      spawn: () => {
        spawnCalls += 1;
        return fakeAppServer().process;
      },
      lifecycle: {
        async completed() {},
        async failed() {},
      },
      async onComplete() {},
    });
    try {
      await expect(manager.startupSweep).rejects.toThrow("Codex device auth root is unsafe");
      expect(spawnCalls).toBe(0);
      expect(await readdir(authRoot)).toEqual([]);
    } finally {
      await chmod(authRoot, 0o700);
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("rejects an auth root owned by a different host user", () => {
    expect(() =>
      assertCodexDeviceAuthRootStat(
        {
          isDirectory: () => true,
          isSymbolicLink: () => false,
          mode: 0o40700,
          uid: 2000,
        },
        1000,
      ),
    ).toThrow("Codex device auth root is unsafe");
  });

  test("failed auth-home removal retains the device lease until an exact retry succeeds", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
    const fake = fakeAppServer();
    let blockRemoval = true;
    let held = false;
    const waiters: Array<() => void> = [];
    let acquisitions = 0;
    let releases = 0;
    const acquireHostLease = async () => {
      while (held) await new Promise<void>((resolve) => waiters.push(resolve));
      held = true;
      acquisitions += 1;
      let released = false;
      return {
        async release() {
          if (released) return;
          released = true;
          releases += 1;
          held = false;
          waiters.shift()?.();
        },
      };
    };
    const manager = createCodexDeviceAuthManager({
      authRoot,
      acquireHostLease,
      removePath: async (path) => {
        if (blockRemoval && path.includes(CODEX_DEVICE_AUTH_HOME_PREFIX)) {
          throw new Error("synthetic residue failure");
        }
        await rm(path, { recursive: true, force: true });
      },
      spawn: () => fake.process,
      lifecycle: {
        async completed() {},
        async failed() {},
      },
      async onComplete() {},
    });
    try {
      const started = await manager.start({
        flowId: "00000000-0000-4000-8000-000000000027",
        userId: "00000000-0000-4000-8000-000000000001",
        label: "Codex",
        riskAckVersion: 2,
        reconnectAccountId: null,
      });
      await expect(manager.cancel(started.flowId)).rejects.toThrow("Codex device auth teardown could not be verified");
      expect(manager.has(started.flowId)).toBeTrue();
      expect({ acquisitions, releases, held }).toEqual({ acquisitions: 1, releases: 0, held: true });

      let independentFinished = false;
      const independentLease = acquireHostLease()
        .then((lease) => lease.release())
        .then(() => {
          independentFinished = true;
        });
      await Bun.sleep(10);
      expect(independentFinished).toBeFalse();

      blockRemoval = false;
      await manager.cancel(started.flowId);
      await withCodexAppServerTimeout(independentLease, 500);
      expect(manager.has(started.flowId)).toBeFalse();
      expect({ acquisitions, releases, held }).toEqual({ acquisitions: 2, releases: 2, held: false });
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("a second worker root check does not scan or block a live device flow", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
    const firstFake = fakeAppServer();
    let firstAuthHome = "";
    let held = false;
    const waiters: Array<() => void> = [];
    const acquireHostLease = async () => {
      while (held) await new Promise<void>((resolve) => waiters.push(resolve));
      held = true;
      let released = false;
      return {
        async release() {
          if (released) return;
          released = true;
          held = false;
          waiters.shift()?.();
        },
      };
    };
    const lifecycle = {
      async completed() {},
      async failed() {},
    };
    const firstManager = createCodexDeviceAuthManager({
      authRoot,
      acquireHostLease,
      spawn: (_command, options) => {
        firstAuthHome = options.env.CODEX_HOME ?? "";
        return firstFake.process;
      },
      lifecycle,
      async onComplete() {},
    });
    try {
      const started = await firstManager.start({
        flowId: "00000000-0000-4000-8000-000000000028",
        userId: "00000000-0000-4000-8000-000000000001",
        label: "Codex",
        riskAckVersion: 2,
        reconnectAccountId: null,
      });
      const secondManager = createCodexDeviceAuthManager({
        authRoot,
        acquireHostLease,
        spawn: () => fakeAppServer().process,
        lifecycle,
        async onComplete() {},
      });
      // The first flow holds the only lease until cancel, so a sweep that waited on it times out here.
      await withCodexAppServerTimeout(secondManager.startupSweep, 500);
      expect(firstManager.has(started.flowId)).toBeTrue();
      await expect(access(firstAuthHome)).resolves.toBeNull();

      await firstManager.cancel(started.flowId);
      await expectRemoved(firstAuthHome);
      await secondManager.shutdown();
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("accepts only the pinned chatgptDeviceCode response", () => {
    expect(
      parseCodexDeviceLoginResponse({
        type: "chatgptDeviceCode",
        loginId: "provider-login-id",
        verificationUrl: "https://auth.openai.com/device",
        userCode: "AAAA-BBBB",
      }),
    ).toEqual({
      loginId: "provider-login-id",
      verificationUrl: "https://auth.openai.com/device",
      userCode: "AAAA-BBBB",
    });
    for (const malformed of [
      { type: "chatgpt", loginId: "x", verificationUrl: "https://example.test", userCode: "x" },
      { type: "chatgptDeviceCode", loginId: "x", verificationUrl: "http://example.test", userCode: "x" },
      { type: "chatgptDeviceCode", loginId: "x", verificationUrl: "not a url", userCode: "x" },
    ]) {
      expect(() => parseCodexDeviceLoginResponse(malformed)).toThrow("Codex device sign-in is unavailable");
    }
  });

  test("forces file credential storage without inheriting worker secrets", () => {
    const previous = {
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      DATABASE_URL: process.env.DATABASE_URL,
      VERCEL_TOKEN: process.env.VERCEL_TOKEN,
      SOMIC_SECRET_ENC_KEY: process.env.SOMIC_SECRET_ENC_KEY,
    };
    try {
      process.env.ANTHROPIC_API_KEY = "synthetic-secret";
      process.env.DATABASE_URL = "synthetic-secret";
      process.env.VERCEL_TOKEN = "synthetic-secret";
      process.env.SOMIC_SECRET_ENC_KEY = "synthetic-secret";
      const env = buildCodexDeviceAuthEnv("/tmp/synthetic-codex-home");
      expect(env.CODEX_HOME).toBe("/tmp/synthetic-codex-home");
      expect(env.CODEX_CLI_AUTH_STORE).toBe("file");
      expect(JSON.stringify(env)).not.toContain("synthetic-secret");
      expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
      expect(env).not.toHaveProperty("DATABASE_URL");
      expect(env).not.toHaveProperty("VERCEL_TOKEN");
      expect(env).not.toHaveProperty("SOMIC_SECRET_ENC_KEY");
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("bounds an app-server request that never answers", async () => {
    await expect(withCodexAppServerTimeout(new Promise(() => {}), 5)).rejects.toThrow(
      "Codex device sign-in is unavailable",
    );
  });

  test("default control-plane mode connects and reconnects when no host-lease dependency is configured", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
    const fake = fakeAppServer();
    let authHome = "";
    let completed!: () => void;
    const completion = new Promise<void>((resolve) => {
      completed = resolve;
    });
    let captured: unknown;
    let persistCount = 0;
    const manager = createCodexDeviceAuthManager({
      authRoot,
      spawn: (_command, options) => {
        authHome = options.env.CODEX_HOME ?? "";
        return fake.process;
      },
      lifecycle: {
        async completed() {
          completed();
        },
        async failed() {
          throw new Error("unexpected failure");
        },
      },
      async onComplete(input) {
        persistCount += 1;
        captured = input;
      },
    });
    try {
      await manager.startupSweep;
      const started = await manager.start({
        flowId: "00000000-0000-4000-8000-000000000010",
        userId: "00000000-0000-4000-8000-000000000001",
        label: "Codex",
        riskAckVersion: 2,
        reconnectAccountId: "00000000-0000-4000-8000-000000000009",
      });
      await writeFile(join(authHome, "auth.json"), JSON.stringify(testAuthJson()), { mode: 0o600 });
      fake.emit({
        method: "account/login/completed",
        params: { loginId: "provider-login-id", success: true },
      });
      fake.emit({
        method: "account/login/completed",
        params: { loginId: "provider-login-id", success: true },
      });
      await withCodexAppServerTimeout(completion, 500);
      expect(captured).toMatchObject({
        reconnectAccountId: "00000000-0000-4000-8000-000000000009",
        authJson: testAuthJson(),
      });
      expect(persistCount).toBe(1);
      expect(started.userCode).toBe("AAAA-BBBB");
      await expectRemoved(authHome);
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("a refused completion fails the flow with the refusal's named reason", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
    const fake = fakeAppServer();
    let authHome = "";
    let failedWith!: (code: unknown) => void;
    const failure = new Promise<unknown>((resolve) => {
      failedWith = resolve;
    });
    const manager = createCodexDeviceAuthManager({
      authRoot,
      spawn: (_command, options) => {
        authHome = options.env.CODEX_HOME ?? "";
        return fake.process;
      },
      lifecycle: {
        async completed() {
          throw new Error("unexpected completion");
        },
        async failed(_userId, _flowId, errorCode) {
          failedWith(errorCode);
        },
      },
      async onComplete() {
        throw new CodexDeviceAuthRefusal("team_provider_blocked");
      },
    });
    try {
      await manager.start({
        flowId: "00000000-0000-4000-8000-000000000013",
        userId: "00000000-0000-4000-8000-000000000001",
        label: "Codex",
        riskAckVersion: 2,
        reconnectAccountId: null,
      });
      await writeFile(join(authHome, "auth.json"), JSON.stringify(testAuthJson()), { mode: 0o600 });
      fake.emit({ method: "account/login/completed", params: { loginId: "provider-login-id", success: true } });
      expect(await withCodexAppServerTimeout(failure, 500)).toBe("team_provider_blocked");
      await expectRemoved(authHome);
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("cancel and failed completion remove the isolated auth home", async () => {
    for (const terminal of ["cancel", "failed"] as const) {
      const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
      const fake = fakeAppServer();
      let authHome = "";
      let failed!: () => void;
      const failure = new Promise<void>((resolve) => {
        failed = resolve;
      });
      const manager = createCodexDeviceAuthManager({
        authRoot,
        spawn: (_command, options) => {
          authHome = options.env.CODEX_HOME ?? "";
          return fake.process;
        },
        lifecycle: {
          async completed() {
            throw new Error("unexpected completion");
          },
          async failed() {
            failed();
          },
        },
        async onComplete() {
          throw new Error("invalid synthetic auth");
        },
      });
      try {
        const started = await manager.start({
          flowId:
            terminal === "cancel" ? "00000000-0000-4000-8000-000000000011" : "00000000-0000-4000-8000-000000000012",
          userId: "00000000-0000-4000-8000-000000000001",
          label: "Codex",
          riskAckVersion: 2,
          reconnectAccountId: null,
        });
        if (terminal === "cancel") {
          await manager.cancel(started.flowId);
          expect(fake.writes.some((message) => message.method === "account/login/cancel")).toBeTrue();
        } else {
          fake.emit({
            method: "account/login/completed",
            params: { loginId: "provider-login-id", success: false },
          });
          await withCodexAppServerTimeout(failure, 500);
        }
        await expectRemoved(authHome);
      } finally {
        await rm(authRoot, { recursive: true, force: true });
      }
    }
  });

  test("cancel completes local teardown when the provider cancel RPC fails", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
    const fake = fakeAppServer({ failCancelFlush: true });
    let authHome = "";
    const manager = createCodexDeviceAuthManager({
      authRoot,
      spawn: (_command, options) => {
        authHome = options.env.CODEX_HOME ?? "";
        return fake.process;
      },
      lifecycle: {
        async completed() {},
        async failed() {},
      },
      async onComplete() {},
    });
    try {
      const started = await manager.start({
        flowId: "00000000-0000-4000-8000-000000000022",
        userId: "00000000-0000-4000-8000-000000000001",
        label: null,
        riskAckVersion: 2,
        reconnectAccountId: null,
      });
      expect(
        manager.matchesIntent(started.flowId, {
          label: null,
          riskAckVersion: 2,
          reconnectAccountId: null,
        }),
      ).toBeTrue();
      expect(
        manager.matchesIntent(started.flowId, {
          label: "Different account",
          riskAckVersion: 2,
          reconnectAccountId: null,
        }),
      ).toBeFalse();
      await expect(manager.cancel(started.flowId)).resolves.toBeUndefined();
      expect(manager.has(started.flowId)).toBeFalse();
      await expectRemoved(authHome);
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("an unverified process teardown blocks account persistence and flow release", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
    const fake = fakeAppServer({ stuckOnExit: true });
    let authHome = "";
    let persisted = false;
    let lifecycleCompletions = 0;
    let lifecycleFailures = 0;
    const flowId = "00000000-0000-4000-8000-000000000013";
    const manager = createCodexDeviceAuthManager({
      authRoot,
      exitGraceMs: 2,
      spawn: (_command, options) => {
        authHome = options.env.CODEX_HOME ?? "";
        return fake.process;
      },
      lifecycle: {
        async completed() {
          lifecycleCompletions += 1;
        },
        async failed() {
          lifecycleFailures += 1;
        },
      },
      async onComplete() {
        persisted = true;
      },
    });
    try {
      await manager.start({
        flowId,
        userId: "00000000-0000-4000-8000-000000000001",
        label: "Codex",
        riskAckVersion: 2,
        reconnectAccountId: null,
      });
      await writeFile(join(authHome, "auth.json"), JSON.stringify(testAuthJson()), { mode: 0o600 });
      fake.emit({
        method: "account/login/completed",
        params: { loginId: "provider-login-id", success: true },
      });
      await Bun.sleep(30);
      expect(persisted).toBeFalse();
      expect(lifecycleCompletions).toBe(0);
      expect(lifecycleFailures).toBe(0);
      expect(manager.has(flowId)).toBeTrue();
      await expectRemoved(authHome);
      await expect(manager.shutdown()).rejects.toThrow("Codex device auth teardown could not be verified");
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("start timeout removes the temporary auth home", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
    const fake = fakeAppServer({ noResponses: true });
    const manager = createCodexDeviceAuthManager({
      authRoot,
      requestTimeoutMs: 2,
      spawn: () => fake.process,
      lifecycle: {
        async completed() {},
        async failed() {},
      },
      async onComplete() {},
    });
    try {
      await expect(
        manager.start({
          flowId: "00000000-0000-4000-8000-000000000014",
          userId: "00000000-0000-4000-8000-000000000001",
          label: "Codex",
          riskAckVersion: 2,
          reconnectAccountId: null,
        }),
      ).rejects.toThrow("Codex device sign-in is unavailable");
      expect(await readdir(authRoot)).toEqual([]);
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("chmod and spawn failures remove every partially-created auth home", async () => {
    for (const failure of ["chmod", "spawn"] as const) {
      const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
      const fake = fakeAppServer();
      const manager = createCodexDeviceAuthManager({
        authRoot,
        chmodPath: async (path, mode) => {
          if (failure === "chmod" && path.includes(CODEX_DEVICE_AUTH_HOME_PREFIX)) {
            throw new Error("synthetic chmod failure");
          }
          await chmod(path, mode);
        },
        spawn: () => {
          if (failure === "spawn") throw new Error("synthetic spawn failure");
          return fake.process;
        },
        lifecycle: {
          async completed() {},
          async failed() {},
        },
        async onComplete() {},
      });
      try {
        await expect(
          manager.start({
            flowId:
              failure === "chmod" ? "00000000-0000-4000-8000-000000000017" : "00000000-0000-4000-8000-000000000018",
            userId: "00000000-0000-4000-8000-000000000001",
            label: "Codex",
            riskAckVersion: 2,
            reconnectAccountId: null,
          }),
        ).rejects.toThrow("Codex device sign-in is unavailable");
        expect(await readdir(authRoot)).toEqual([]);
      } finally {
        await rm(authRoot, { recursive: true, force: true });
      }
    }
  });

  test("auth-home removal failure blocks persistence and reuse until exact teardown succeeds", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
    const fakes: ReturnType<typeof fakeAppServer>[] = [];
    let authHome = "";
    let persisted = false;
    let lifecycleCompletions = 0;
    let lifecycleFailures = 0;
    let leaseAcquisitions = 0;
    let leaseReleases = 0;
    let blockRemoval = true;
    let removalAttempts = 0;
    const flowId = "00000000-0000-4000-8000-000000000019";
    const userId = "00000000-0000-4000-8000-000000000001";
    const manager = createCodexDeviceAuthManager({
      authRoot,
      acquireHostLease: async () => {
        leaseAcquisitions += 1;
        let released = false;
        return {
          async release() {
            if (released) return;
            released = true;
            leaseReleases += 1;
          },
        };
      },
      removePath: async (path) => {
        if (path.includes(CODEX_DEVICE_AUTH_HOME_PREFIX)) {
          removalAttempts += 1;
          if (blockRemoval) throw new Error("synthetic residue failure");
        }
        await rm(path, { recursive: true, force: true });
      },
      spawn: (_command, options) => {
        authHome = options.env.CODEX_HOME ?? "";
        const fake = fakeAppServer();
        fakes.push(fake);
        return fake.process;
      },
      lifecycle: {
        async completed() {
          lifecycleCompletions += 1;
        },
        async failed() {
          lifecycleFailures += 1;
        },
      },
      async onComplete() {
        persisted = true;
      },
    });
    try {
      await manager.start({
        flowId,
        userId,
        label: "Codex",
        riskAckVersion: 2,
        reconnectAccountId: null,
      });
      await writeFile(join(authHome, "auth.json"), JSON.stringify(testAuthJson()), { mode: 0o600 });
      fakes[0]?.emit({
        method: "account/login/completed",
        params: { loginId: "provider-login-id", success: true },
      });
      await waitUntil(() => removalAttempts >= 1);
      expect(persisted).toBeFalse();
      expect(lifecycleCompletions).toBe(0);
      expect(lifecycleFailures).toBe(0);
      expect(manager.has(flowId)).toBeTrue();
      expect(leaseAcquisitions).toBe(1);
      expect(leaseReleases).toBe(0);
      expect(removalAttempts).toBe(1);

      blockRemoval = false;
      await manager.cancel(flowId);
      expect(manager.has(flowId)).toBeFalse();
      expect(leaseReleases).toBe(1);
      expect(removalAttempts).toBe(2);
      const next = await manager.start({
        flowId: "00000000-0000-4000-8000-000000000020",
        userId,
        label: "Codex retry",
        riskAckVersion: 2,
        reconnectAccountId: null,
      });
      await manager.cancel(next.flowId);
      expect(leaseAcquisitions).toBe(2);
      expect(leaseReleases).toBe(leaseAcquisitions);
      await expect(manager.shutdown()).resolves.toBeUndefined();
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("an app-server crash records failure and releases the flow", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
    const fake = fakeAppServer();
    let authHome = "";
    let failed!: () => void;
    const failure = new Promise<void>((resolve) => {
      failed = resolve;
    });
    const flowId = "00000000-0000-4000-8000-000000000021";
    const manager = createCodexDeviceAuthManager({
      authRoot,
      spawn: (_command, options) => {
        authHome = options.env.CODEX_HOME ?? "";
        return fake.process;
      },
      lifecycle: {
        async completed() {},
        async failed() {
          failed();
        },
      },
      async onComplete() {},
    });
    try {
      await manager.start({
        flowId,
        userId: "00000000-0000-4000-8000-000000000001",
        label: "Codex",
        riskAckVersion: 2,
        reconnectAccountId: null,
      });
      fake.crash();
      await withCodexAppServerTimeout(failure, 500);
      await expectRemoved(authHome);
      expect(manager.has(flowId)).toBeFalse();
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("device-flow expiry kills the app-server and removes its auth home", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
    const fake = fakeAppServer();
    let authHome = "";
    let failed!: () => void;
    const failure = new Promise<void>((resolve) => {
      failed = resolve;
    });
    const manager = createCodexDeviceAuthManager({
      authRoot,
      timeoutMs: 5,
      spawn: (_command, options) => {
        authHome = options.env.CODEX_HOME ?? "";
        return fake.process;
      },
      lifecycle: {
        async completed() {},
        async failed() {
          failed();
        },
      },
      async onComplete() {},
    });
    try {
      await manager.start({
        flowId: "00000000-0000-4000-8000-000000000015",
        userId: "00000000-0000-4000-8000-000000000001",
        label: "Codex",
        riskAckVersion: 2,
        reconnectAccountId: null,
      });
      await withCodexAppServerTimeout(failure, 500);
      await expectRemoved(authHome);
      expect(manager.has("00000000-0000-4000-8000-000000000015")).toBeFalse();
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("expiry retains the flow and writes no cleanup status when auth-home removal fails", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
    const fake = fakeAppServer();
    let lifecycleFailures = 0;
    let blockRemoval = true;
    let removalAttempts = 0;
    const flowId = "00000000-0000-4000-8000-000000000023";
    const manager = createCodexDeviceAuthManager({
      authRoot,
      timeoutMs: 5,
      removePath: async (path) => {
        removalAttempts += 1;
        if (blockRemoval) throw new Error("synthetic residue failure");
        await rm(path, { recursive: true, force: true });
      },
      spawn: () => fake.process,
      lifecycle: {
        async completed() {},
        async failed() {
          lifecycleFailures += 1;
        },
      },
      async onComplete() {},
    });
    try {
      await manager.start({
        flowId,
        userId: "00000000-0000-4000-8000-000000000001",
        label: null,
        riskAckVersion: 2,
        reconnectAccountId: null,
      });
      await waitUntil(() => removalAttempts >= 1);
      expect(lifecycleFailures).toBe(0);
      expect(manager.has(flowId)).toBeTrue();
      blockRemoval = false;
      await manager.cancel(flowId);
      expect(manager.has(flowId)).toBeFalse();
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("shutdown drains every pending app-server auth home", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
    const fake = fakeAppServer();
    let authHome = "";
    const manager = createCodexDeviceAuthManager({
      authRoot,
      spawn: (_command, options) => {
        authHome = options.env.CODEX_HOME ?? "";
        return fake.process;
      },
      lifecycle: {
        async completed() {},
        async failed() {},
      },
      async onComplete() {},
    });
    try {
      await manager.start({
        flowId: "00000000-0000-4000-8000-000000000016",
        userId: "00000000-0000-4000-8000-000000000001",
        label: "Codex",
        riskAckVersion: 2,
        reconnectAccountId: null,
      });
      await manager.shutdown();
      await expectRemoved(authHome);
      expect(manager.has("00000000-0000-4000-8000-000000000016")).toBeFalse();
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("shutdown awaits completion persistence before releasing the pending flow", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
    const fake = fakeAppServer();
    let authHome = "";
    let releasePersistence!: () => void;
    const persistenceGate = new Promise<void>((resolve) => {
      releasePersistence = resolve;
    });
    let persistenceStarted!: () => void;
    const persistenceStart = new Promise<void>((resolve) => {
      persistenceStarted = resolve;
    });
    const manager = createCodexDeviceAuthManager({
      authRoot,
      spawn: (_command, options) => {
        authHome = options.env.CODEX_HOME ?? "";
        return fake.process;
      },
      lifecycle: {
        async completed() {},
        async failed() {},
      },
      async onComplete() {
        persistenceStarted();
        await persistenceGate;
      },
    });
    try {
      const flowId = "00000000-0000-4000-8000-000000000024";
      const userId = "00000000-0000-4000-8000-000000000001";
      await manager.start({
        flowId,
        userId,
        label: null,
        riskAckVersion: 2,
        reconnectAccountId: null,
      });
      await writeFile(join(authHome, "auth.json"), JSON.stringify(testAuthJson()), { mode: 0o600 });
      fake.emit({
        method: "account/login/completed",
        params: { loginId: "provider-login-id", success: true },
      });
      await withCodexAppServerTimeout(persistenceStart, 500);
      expect(
        manager.matchesIntent(flowId, {
          label: null,
          riskAckVersion: 2,
          reconnectAccountId: null,
        }),
      ).toBeTrue();
      await expect(
        manager.start({
          flowId: "00000000-0000-4000-8000-000000000025",
          userId,
          label: "Replacement",
          riskAckVersion: 2,
          reconnectAccountId: null,
        }),
      ).rejects.toThrow("Codex device sign-in is unavailable");
      let cancelFinished = false;
      const cancel = manager.cancel(flowId).then(() => {
        cancelFinished = true;
      });
      await Bun.sleep(10);
      expect(cancelFinished).toBeFalse();
      let shutdownFinished = false;
      const shutdown = manager.shutdown().then(() => {
        shutdownFinished = true;
      });
      await Bun.sleep(10);
      expect(shutdownFinished).toBeFalse();
      releasePersistence();
      await withCodexAppServerTimeout(cancel, 500);
      await withCodexAppServerTimeout(shutdown, 500);
      expect(cancelFinished).toBeTrue();
      expect(shutdownFinished).toBeTrue();
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("stale-root admission retains exclusion until exact verified-empty retry", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
    const staleHome = join(authRoot, `${CODEX_DEVICE_AUTH_HOME_PREFIX}stale`);
    await mkdir(staleHome);
    let held = false;
    const waiters: Array<() => void> = [];
    let acquisitions = 0;
    let releases = 0;
    const acquireHostLease = async () => {
      while (held) await new Promise<void>((resolve) => waiters.push(resolve));
      held = true;
      acquisitions += 1;
      let released = false;
      return {
        async release() {
          if (released) return;
          released = true;
          releases += 1;
          held = false;
          waiters.shift()?.();
        },
      };
    };
    let spawnCalls = 0;
    const manager = createCodexDeviceAuthManager({
      authRoot,
      acquireHostLease,
      spawn: () => {
        spawnCalls += 1;
        return fakeAppServer().process;
      },
      lifecycle: {
        async completed() {},
        async failed() {},
      },
      async onComplete() {},
    });
    try {
      await expect(manager.startupSweep).resolves.toBeUndefined();
      await expect(
        manager.start({
          flowId: "00000000-0000-4000-8000-000000000030",
          userId: "00000000-0000-4000-8000-000000000001",
          label: "Codex",
          riskAckVersion: 2,
          reconnectAccountId: null,
        }),
      ).rejects.toThrow("Codex device sign-in is unavailable");
      expect(spawnCalls).toBe(0);
      expect({ acquisitions, releases, held }).toEqual({ acquisitions: 1, releases: 0, held: true });
      await expect(access(staleHome)).resolves.toBeNull();

      let independentFinished = false;
      const independentLease = acquireHostLease()
        .then((lease) => lease.release())
        .then(() => {
          independentFinished = true;
        });
      await Bun.sleep(10);
      expect(independentFinished).toBeFalse();

      await rm(staleHome, { recursive: true, force: true });
      const started = await manager.start({
        flowId: "00000000-0000-4000-8000-000000000031",
        userId: "00000000-0000-4000-8000-000000000001",
        label: "Codex",
        riskAckVersion: 2,
        reconnectAccountId: null,
      });
      expect(spawnCalls).toBe(1);
      expect({ acquisitions, releases, held }).toEqual({ acquisitions: 1, releases: 0, held: true });

      await manager.cancel(started.flowId);
      await withCodexAppServerTimeout(independentLease, 500);
      expect({ acquisitions, releases, held }).toEqual({ acquisitions: 2, releases: 2, held: false });
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("shutdown keeps stale-root exclusion until exact verified-empty release", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-device-manager-"));
    const staleHome = join(authRoot, `${CODEX_DEVICE_AUTH_HOME_PREFIX}stale`);
    await mkdir(staleHome);
    let held = false;
    const waiters: Array<() => void> = [];
    let releases = 0;
    const acquireHostLease = async () => {
      while (held) await new Promise<void>((resolve) => waiters.push(resolve));
      held = true;
      let released = false;
      return {
        async release() {
          if (released) return;
          released = true;
          releases += 1;
          held = false;
          waiters.shift()?.();
        },
      };
    };
    const manager = createCodexDeviceAuthManager({
      authRoot,
      acquireHostLease,
      spawn: () => fakeAppServer().process,
      lifecycle: {
        async completed() {},
        async failed() {},
      },
      async onComplete() {},
    });
    try {
      await expect(
        manager.start({
          flowId: "00000000-0000-4000-8000-000000000032",
          userId: "00000000-0000-4000-8000-000000000001",
          label: "Codex",
          riskAckVersion: 2,
          reconnectAccountId: null,
        }),
      ).rejects.toThrow("Codex device sign-in is unavailable");

      let independentFinished = false;
      const independentLease = acquireHostLease()
        .then((lease) => lease.release())
        .then(() => {
          independentFinished = true;
        });
      await expect(manager.shutdown()).rejects.toThrow("Codex device auth teardown could not be verified");
      await Bun.sleep(10);
      expect(independentFinished).toBeFalse();
      expect({ releases, held }).toEqual({ releases: 0, held: true });

      await rm(staleHome, { recursive: true, force: true });
      await manager.shutdown();
      await withCodexAppServerTimeout(independentLease, 500);
      expect({ releases, held }).toEqual({ releases: 2, held: false });
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });
});
