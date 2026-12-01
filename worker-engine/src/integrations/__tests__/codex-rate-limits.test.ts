import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { access, chmod, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CodexRateLimitsTeardownError,
  createCodexRateLimitsReader,
  parseCodexRateLimitsResponse,
} from "../codex-rate-limits.ts";

function authJson(lastRefresh = "2026-08-03T00:00:00Z", refreshToken = "synthetic-refresh-token") {
  const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return {
    auth_mode: "chatgpt" as const,
    OPENAI_API_KEY: null,
    tokens: {
      id_token: `${encoded({ alg: "RS256" })}.${encoded({
        iss: "https://auth.openai.com",
        "https://api.openai.com/auth": { chatgpt_account_id: "acct-test" },
      })}.c2lnbmF0dXJl`,
      access_token: "synthetic-access-token",
      refresh_token: refreshToken,
      account_id: "acct-test",
    },
    last_refresh: lastRefresh,
  };
}

function fakeAppServer(
  result: unknown,
  options: {
    noRateResponse?: boolean;
    error?: unknown;
    /** Rewrites $CODEX_HOME/auth.json before answering, as Codex does when it refreshes a stale login. */
    rotateAuthIn?: () => string;
  } = {},
) {
  let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
  let resolveExit!: (code: number) => void;
  const writes: Array<Record<string, unknown>> = [];
  const encoder = new TextEncoder();
  const stdout = new ReadableStream<Uint8Array>({ start: (controller) => (stdoutController = controller) });
  const exited = new Promise<number>((resolve) => (resolveExit = resolve));
  let closed = false;
  const process = {
    stdin: {
      write(data: string) {
        for (const line of data.trim().split("\n")) {
          if (!line) continue;
          const message = JSON.parse(line) as Record<string, unknown>;
          writes.push(message);
          if (message.method === "initialize") {
            stdoutController.enqueue(encoder.encode(`${JSON.stringify({ id: message.id, result: {} })}\n`));
          }
          if (message.method === "account/rateLimits/read") {
            const authHome = options.rotateAuthIn?.();
            if (authHome) {
              writeFileSync(
                join(authHome, "auth.json"),
                JSON.stringify(authJson("2026-10-22T00:00:00Z", "rotated-refresh-token")),
              );
            }
            if (!options.noRateResponse) {
              const reply =
                options.error === undefined ? { id: message.id, result } : { id: message.id, error: options.error };
              stdoutController.enqueue(encoder.encode(`${JSON.stringify(reply)}\n`));
            }
          }
        }
        return data.length;
      },
      async flush() {},
      end() {},
    },
    stdout,
    stderr: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
    exited,
    kill() {
      if (closed) return;
      closed = true;
      stdoutController.close();
      resolveExit(0);
    },
  };
  return { process, writes };
}

const validResponse = {
  rateLimits: {
    primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: 1_800_000_000 },
  },
};

describe("Codex rate-limit app-server boundary", () => {
  test("parses Unix-second windows and fails a present but malformed value", () => {
    expect(parseCodexRateLimitsResponse(validResponse)).toEqual({
      primary: { used_percent: 23, window_duration_mins: 300, resets_at: 1_800_000_000 },
      secondary: null,
    });
    for (const malformed of [
      null,
      { rateLimits: null },
      { rateLimits: { primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: 1_800_000_000_000 } } },
      { rateLimits: { primary: { usedPercent: Number.NaN, windowDurationMins: 300, resetsAt: 1_800_000_000 } } },
      { rateLimits: { primary: { usedPercent: -1, windowDurationMins: 300, resetsAt: 1_800_000_000 } } },
      { rateLimits: { primary: { usedPercent: 23, windowDurationMins: 0, resetsAt: 1_800_000_000 } } },
      { rateLimits: { primary: validResponse.rateLimits.primary, secondary: { usedPercent: "23" } } },
    ]) {
      expect(() => parseCodexRateLimitsResponse(malformed)).toThrow();
    }
  });

  test("reads the nullable shapes Codex's protocol allows as missing windows, and caps overuse at 100%", () => {
    const weekly = { usedPercent: 40, windowDurationMins: 10_080, resetsAt: 1_800_000_000 };
    const shownWeekly = { used_percent: 40, window_duration_mins: 10_080, resets_at: 1_800_000_000 };
    expect(parseCodexRateLimitsResponse({ rateLimits: { primary: null, secondary: null } })).toEqual({
      primary: null,
      secondary: null,
    });
    expect(parseCodexRateLimitsResponse({ rateLimits: { primary: null, secondary: weekly } })).toEqual({
      primary: null,
      secondary: shownWeekly,
    });
    expect(
      parseCodexRateLimitsResponse({
        rateLimits: { primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: null }, secondary: weekly },
      }),
    ).toEqual({ primary: null, secondary: shownWeekly });
    expect(
      parseCodexRateLimitsResponse({
        rateLimits: { primary: { usedPercent: 0, windowDurationMins: null, resetsAt: 1_800_000_000 } },
      }),
    ).toEqual({ primary: null, secondary: null });
    expect(
      parseCodexRateLimitsResponse({
        rateLimits: { primary: { usedPercent: 104, windowDurationMins: 300, resetsAt: 1_800_000_000 } },
      }),
    ).toEqual({ primary: { used_percent: 100, window_duration_mins: 300, resets_at: 1_800_000_000 }, secondary: null });
  });

  test("sends initialize and rateLimits/read only, captures a validated refresh, and removes the auth home", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-rate-root-"));
    const fake = fakeAppServer(validResponse);
    const reader = createCodexRateLimitsReader({ authRoot, command: "/opt/codex", spawn: () => fake.process as never });
    try {
      const result = await reader.read(authJson());
      expect(result.usage?.primary?.used_percent).toBe(23);
      expect(result.refreshedAuth?.last_refresh).toBe("2026-08-03T00:00:00Z");
      expect(fake.writes.map((message) => message.method).filter(Boolean)).toEqual([
        "initialize",
        "initialized",
        "account/rateLimits/read",
      ]);
      expect(fake.writes.some((message) => /thread|turn|message|exec|model/i.test(String(message.method)))).toBeFalse();
      expect(await Array.fromAsync(new Bun.Glob("codex-quota-*").scan({ cwd: authRoot }))).toEqual([]);
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("bounds an unanswered read and verifies cleanup before returning unavailable", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-rate-root-"));
    const fake = fakeAppServer(validResponse, { noRateResponse: true });
    const reader = createCodexRateLimitsReader({
      authRoot,
      command: "/opt/codex",
      requestTimeoutMs: 5,
      spawn: () => fake.process as never,
    });
    try {
      expect(await reader.read(authJson())).toEqual({ usage: null, refreshedAuth: authJson() });
      expect(await Array.fromAsync(new Bun.Glob("codex-quota-*").scan({ cwd: authRoot }))).toEqual([]);
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("removes the credential home when app-server spawn fails", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-rate-root-"));
    const reader = createCodexRateLimitsReader({
      authRoot,
      command: "/opt/codex",
      spawn: () => {
        throw new Error("synthetic spawn failure");
      },
    });
    try {
      expect(await reader.read(authJson())).toEqual({ usage: null, refreshedAuth: null });
      expect(await Array.fromAsync(new Bun.Glob("codex-quota-*").scan({ cwd: authRoot }))).toEqual([]);
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  // Codex refreshes a stale login while serving the request, which rotates its
  // single-use refresh token; whatever the read then returns, the new login
  // must reach the caller or the stored one is already spent.
  for (const [name, rate] of [
    ["the read succeeds", { result: validResponse }],
    ["the read reports no primary window", { result: { rateLimits: { primary: null, secondary: null } } }],
    ["the usage backend errors", { error: { code: -32603, message: "usage backend 502" } }],
    ["the response is malformed", { result: { rateLimits: { primary: { usedPercent: "high" } } } }],
    ["the read times out", { noRateResponse: true }],
  ] as const) {
    test(`hands back the login Codex rotated when ${name}`, async () => {
      const authRoot = await mkdtemp(join(tmpdir(), "codex-rate-root-"));
      let authHome = "";
      const fake = fakeAppServer("result" in rate ? rate.result : undefined, {
        ...("error" in rate ? { error: rate.error } : {}),
        ...("noRateResponse" in rate ? { noRateResponse: true } : {}),
        rotateAuthIn: () => authHome,
      });
      const reader = createCodexRateLimitsReader({
        authRoot,
        command: "/opt/codex",
        requestTimeoutMs: 50,
        spawn: (_command, options) => {
          authHome = options.env.CODEX_HOME as string;
          return fake.process as never;
        },
      });
      try {
        const result = await reader.read(authJson());
        expect(result.refreshedAuth?.tokens.refresh_token).toBe("rotated-refresh-token");
        expect(result.usage === null).toBe(!["the read succeeds", "the read reports no primary window"].includes(name));
        expect(await Array.fromAsync(new Bun.Glob("codex-quota-*").scan({ cwd: authRoot }))).toEqual([]);
      } finally {
        await rm(authRoot, { recursive: true, force: true });
      }
    });
  }

  // Sibling of the personal-turn host roots (#2570): this root is a fixed name
  // in the shared temp directory too, so it must refuse one it does not own.
  test("refuses a quota root another user owns or that is open to others, before a login copy lands", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-rate-root-"));
    let spawns = 0;
    const reader = createCodexRateLimitsReader({
      authRoot,
      command: "/opt/codex",
      spawn: () => {
        spawns += 1;
        return fakeAppServer(validResponse).process as never;
      },
    });
    const realGetuid = process.getuid;
    try {
      const workerUid = (realGetuid?.() ?? 0) + 4242;
      process.getuid = () => workerUid;
      await expect(reader.read(authJson())).rejects.toThrow("Codex remaining usage root is unsafe");
      process.getuid = realGetuid;
      await chmod(authRoot, 0o770);
      await expect(reader.read(authJson())).rejects.toThrow("Codex remaining usage root is unsafe");
      expect(spawns).toBe(0);
      expect(await readdir(authRoot)).toEqual([]);
      expect((await stat(authRoot)).mode & 0o777).toBe(0o770);
    } finally {
      process.getuid = realGetuid;
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("does not scan or block on stale quota homes before a read", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-rate-root-"));
    const staleHome = join(authRoot, "codex-quota-stale");
    await mkdir(staleHome, { mode: 0o700 });
    let spawns = 0;
    const reader = createCodexRateLimitsReader({
      authRoot,
      command: "/opt/codex",
      spawn: () => {
        spawns += 1;
        return fakeAppServer(validResponse).process as never;
      },
      removePath: async (path) => {
        if (path === staleHome) throw new Error("stale home must not be scanned");
        await rm(path, { recursive: true, force: true });
      },
    });
    try {
      expect((await reader.read(authJson())).usage?.primary?.used_percent).toBe(23);
      expect(spawns).toBe(1);
      await expect(access(staleHome)).resolves.toBeNull();
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });

  test("blocks functional usage until exact-home removal succeeds on retry", async () => {
    const authRoot = await mkdtemp(join(tmpdir(), "codex-rate-root-"));
    const fake = fakeAppServer(validResponse);
    let removals = 0;
    let attemptedRemovalPath = "";
    let removalFails = true;
    const reader = createCodexRateLimitsReader({
      authRoot,
      command: "/opt/codex",
      spawn: () => fake.process as never,
      removePath: async (path) => {
        removals += 1;
        attemptedRemovalPath = path;
        if (removalFails) throw new Error(`synthetic removal failure for ${path.length} chars`);
        await rm(path, { recursive: true, force: true });
      },
    });
    try {
      let failure: unknown;
      try {
        await reader.read(authJson());
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(CodexRateLimitsTeardownError);
      // The login read back before teardown failed still reaches the caller.
      expect((failure as CodexRateLimitsTeardownError).refreshedAuth).toEqual(authJson());
      expect(removals).toBe(1);
      await expect(access(attemptedRemovalPath)).resolves.toBeNull();
      removalFails = false;
      await (failure as CodexRateLimitsTeardownError).retryTeardown();
      expect(removals).toBe(2);
      await expect(access(attemptedRemovalPath)).rejects.toThrow();
    } finally {
      await rm(authRoot, { recursive: true, force: true });
    }
  });
});
