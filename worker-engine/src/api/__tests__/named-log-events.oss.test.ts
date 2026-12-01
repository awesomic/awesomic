/**
 * The named log events at their real emit sites (auth, invites, the API error handler, the
 * scheduler), plus the no-PII/no-secret audit over every line those sites and the turn/worker
 * events write. The same masked line goes to stdout and to the LOG_DIR file
 * (`shared/__tests__/log-file-sink.test.ts`), so auditing the written line covers both.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { hashPassword } from "@/auth/helpers.ts";
import type { PgPool } from "@/db/pool.ts";
import { logTurnFinished } from "@/queue/turn-finished-log.ts";
import { dispatchClaimedFire } from "@/scheduler/start-scheduled-turn.ts";
import { workerStartedEvent } from "@/shared/log-events.ts";
import { createLogger, overrideLogLevelForTest } from "@/shared/logger.ts";
import { createTurnSecretMask, registerActiveTurnSecretMask } from "@/shared/turn-secret-mask.ts";
import { withErrorHandler } from "../middleware/error-handler.ts";
import { assignRequestId, requestIdOf } from "../request-id.ts";
import { createAuthHandlers } from "../routes/auth.ts";
import { createInviteHandlers } from "../routes/invites.ts";

const USER_ID = "22222222-2222-4222-8222-222222222222";
const TEAM_ID = "33333333-3333-4333-8333-333333333333";
const INVITE_TOKEN = "44444444-4444-4444-8444-444444444444";
const EMAIL = "teammate@example.com";
const PASSWORD = "CorrectPassword1!";
const passwordHash = await hashPassword(PASSWORD);

let written: Record<string, unknown>[];
let origOut: typeof process.stdout.write;
let origErr: typeof process.stderr.write;
let restoreLogLevel: () => void;

beforeEach(() => {
  // The named events are info lines; CI runs with LOG_LEVEL=error, which would drop them.
  restoreLogLevel = overrideLogLevelForTest("info");
  written = [];
  origOut = process.stdout.write;
  origErr = process.stderr.write;
  const capture = ((chunk: string) => {
    for (const line of String(chunk).split("\n")) {
      if (line.trim().startsWith("{")) written.push(JSON.parse(line));
    }
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = capture;
  process.stderr.write = capture;
});

afterEach(() => {
  process.stdout.write = origOut;
  process.stderr.write = origErr;
  restoreLogLevel();
});

const eventsNamed = (name: string) => written.filter((entry) => entry.event === name);

function request(path: string, body?: unknown): Request {
  const req = new Request(`https://studio.example.com${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  assignRequestId(req);
  return req;
}

function authPool(): PgPool {
  const query = async (sql: string) => {
    if (sql.includes("SELECT id, email, name, password_hash")) {
      return {
        rows: [
          {
            id: USER_ID,
            email: EMAIL,
            name: "Teammate",
            password_hash: passwordHash,
            email_verified: true,
            role: "user",
            avatar_url: null,
            access_claim_pending: false,
          },
        ],
      };
    }
    if (sql.includes("FOR UPDATE")) {
      return {
        rows: [
          {
            id: USER_ID,
            email: EMAIL,
            name: "Teammate",
            role: "user",
            avatar_url: null,
            profile_public: false,
            agent_model_toggles: { providers: {}, models: {} },
          },
        ],
      };
    }
    if (sql.includes("FROM memberships")) return { rows: [{ team_id: TEAM_ID, team_name: "T", team_role: "owner" }] };
    return { rows: [], rowCount: 1 };
  };
  return { query, connect: async () => ({ query, release: () => {} }) } as unknown as PgPool;
}

describe("auth events", () => {
  test("a password sign-in writes auth.login with the user id and the request id", async () => {
    const req = request("/auth/login", { email: EMAIL, password: PASSWORD });
    const res = await createAuthHandlers(authPool()).handleLogin(req);
    expect(res.status).toBe(200);
    const [login] = eventsNamed("auth.login");
    expect(login).toMatchObject({ event: "auth.login", user_id: USER_ID });
    expect(login?.request_id).toBe(requestIdOf(req));
  });

  test("a wrong password and an unknown email each write auth.login_failed, never the email", async () => {
    const auth = createAuthHandlers(authPool());
    await expect(
      auth.handleLogin(request("/auth/login", { email: EMAIL, password: "Wrong1!wrong" })),
    ).rejects.toThrow();
    const unknownPool = { query: async () => ({ rows: [] }) } as unknown as PgPool;
    await expect(
      createAuthHandlers(unknownPool).handleLogin(
        request("/auth/login", { email: "nobody@example.com", password: "x" }),
      ),
    ).rejects.toThrow();
    const failed = eventsNamed("auth.login_failed");
    expect(failed).toHaveLength(2);
    expect(failed[0]).toMatchObject({ user_id: USER_ID });
    expect("user_id" in (failed[1] ?? {})).toBe(false);
    expect(JSON.stringify(failed)).not.toContain("example.com");
  });

  test("sign-out writes auth.logout", async () => {
    const ctx = { userId: USER_ID, sessionToken: "session-secret-value" } as never;
    await createAuthHandlers(authPool()).handleLogout(request("/auth/logout"), ctx);
    expect(eventsNamed("auth.logout")).toEqual([
      expect.objectContaining({ event: "auth.logout", user_id: USER_ID, request_id: expect.any(String) }),
    ]);
  });

  test("accepting an invite as a new user writes user.registered with the invite's team", async () => {
    const query = async (sql: string) => {
      if (sql.includes("FROM invitations")) {
        return {
          rows: [
            {
              id: "i1",
              team_id: TEAM_ID,
              team_name: "T",
              email: EMAIL,
              role: "member",
              status: "pending",
              active: true,
              invited_by: "u0",
            },
          ],
        };
      }
      if (sql.includes("SELECT 1 FROM users")) return { rows: [] };
      if (sql.includes("INSERT INTO users")) return { rows: [{ id: USER_ID, email: EMAIL, name: "Teammate" }] };
      return { rows: [], rowCount: 1 };
    };
    const pool = { query, connect: async () => ({ query, release: () => {} }) } as unknown as PgPool;
    const handlers = createInviteHandlers(pool, "invite-only") as unknown as Record<
      string,
      (...args: unknown[]) => Promise<Response>
    >;
    const register = handlers.handleRegisterInvite;
    expect(register).toBeDefined();
    const res = await register?.(
      request("/invites/tok/register", { email: EMAIL, password: PASSWORD, name: "Teammate" }),
      INVITE_TOKEN,
    );
    expect(res?.status).toBe(201);
    expect(eventsNamed("user.registered")).toEqual([
      expect.objectContaining({ event: "user.registered", user_id: USER_ID, team_id: TEAM_ID }),
    ]);
  });
});

describe("http.error", () => {
  test("a 5xx writes http.error with route, method, status, request id and the error", async () => {
    const handler = withErrorHandler(async () => {
      throw new Error("database exploded");
    });
    const req = request("/projects");
    const res = await handler(req);
    expect(res.status).toBe(500);
    const [entry] = eventsNamed("http.error");
    expect(entry).toMatchObject({
      event: "http.error",
      route_id: null,
      method: "POST",
      status: 500,
      request_id: expect.any(String),
      error: "Error: database exploded",
    });
  });

  test("a 4xx is not an http.error", async () => {
    const { ValidationError } = await import("@/shared/index.ts");
    const fourXX = withErrorHandler(async () => {
      throw new ValidationError("bad input");
    });
    await fourXX(request("/x"));
    expect(eventsNamed("http.error")).toEqual([]);
  });
});

describe("schedule.fired", () => {
  test("a queued fire writes schedule.fired with the schedule and task ids", async () => {
    const recorder = {
      markExecutionEnqueued: async () => {},
      attachTask: async () => {},
      skipExecutionAndRefund: async () => {},
      completeExecution: async () => {},
    };
    const runTurn = async () => ({ status: "queued", taskId: "task-9", sessionId: "s", messageId: "m" });
    await dispatchClaimedFire(
      {} as never,
      recorder as never,
      { schedule: { id: "sched-1", task_id: "task-9" } as never, executionId: "e1" },
      runTurn as never,
    );
    expect(eventsNamed("schedule.fired")).toEqual([
      expect.objectContaining({ event: "schedule.fired", schedule_id: "sched-1", task_id: "task-9" }),
    ]);
  });
});

describe("no PII or secrets in log lines", () => {
  const FORBIDDEN_KEYS = new Set(["email", "prompt", "password", "token", "authorization"]);
  const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
  // Default secret shapes (gitleaks-style): provider keys, GitHub tokens, JWTs, Bearer headers.
  const SECRET_RES = [
    /sk-ant-[A-Za-z0-9_-]{10,}/,
    /sk-[A-Za-z0-9]{20,}/,
    /gh[pousr]_[A-Za-z0-9]{20,}/,
    /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
    /Bearer\s+[A-Za-z0-9._-]{10,}/,
    /AKIA[0-9A-Z]{16}/,
  ];

  function audit(entries: Record<string, unknown>[]): string[] {
    const problems: string[] = [];
    const walk = (value: unknown, path: string) => {
      if (typeof value === "string") {
        if (EMAIL_RE.test(value)) problems.push(`${path}: email`);
        for (const re of SECRET_RES) if (re.test(value)) problems.push(`${path}: secret ${re}`);
      } else if (value && typeof value === "object") {
        for (const [key, child] of Object.entries(value)) {
          if (FORBIDDEN_KEYS.has(key.toLowerCase())) problems.push(`${path}.${key}: forbidden key`);
          walk(child, `${path}.${key}`);
        }
      }
    };
    for (const [i, entry] of entries.entries()) walk(entry, `line${i}`);
    return problems;
  }

  test("every named event and a forced error with a live turn secret write no PII or secret", async () => {
    const auth = createAuthHandlers(authPool());
    await auth.handleLogin(request("/auth/login", { email: EMAIL, password: PASSWORD }));
    await expect(
      auth.handleLogin(request("/auth/login", { email: EMAIL, password: "Wrong1!wrong" })),
    ).rejects.toThrow();
    await auth.handleLogout(request("/auth/logout"), { userId: USER_ID, sessionToken: "s" } as never);
    await withErrorHandler(async () => {
      throw new Error("upstream failed at https://api.example.test/v1?key=sk-ant-api03-SYNTHETICSYNTHETIC");
    })(request("/projects"));
    const log = createLogger("audit");
    log.info("Worker Engine ready", workerStartedEvent());
    logTurnFinished(log, {
      ids: { taskId: "t", sessionId: "s", userId: USER_ID, teamId: TEAM_ID },
      route: { provider: "claude", model: "m", status: "error" },
      durationMs: 5,
      outcome: { failed: true, streamErr: new Error("boom"), doneErr: null, postTurnErr: null, failureMessage: "boom" },
      receipt: null,
    });
    // A turn's GitHub token in an error is masked before the line is written.
    const turnSecret = "ghp_SYNTHETICTOKENVALUE1234567890";
    const unregister = registerActiveTurnSecretMask(createTurnSecretMask([{ value: turnSecret, replacement: "[x]" }]));
    try {
      log.error("forced failure", { error: `git push failed with ${turnSecret}` });
    } finally {
      unregister();
    }

    for (const name of [
      "auth.login",
      "auth.login_failed",
      "auth.logout",
      "http.error",
      "worker.started",
      "turn.finished",
    ]) {
      expect(eventsNamed(name).length).toBeGreaterThan(0);
    }
    expect(JSON.stringify(written)).not.toContain(turnSecret);
    expect(audit(written)).toEqual([]);
  });
});
