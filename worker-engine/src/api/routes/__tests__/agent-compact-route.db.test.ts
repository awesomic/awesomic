/**
 * The manual compaction route when Studio's own Anthropic account has run out
 * of credit (Sentry 7837690804): the person gets one typed 503 with Studio-side
 * copy, the outage is filed exactly once, and the attempt that spent nothing
 * gives back its cooldown so "Try again" asks the provider again.
 *
 * Driven through `withErrorHandler`, the wrapper production mounts the route
 * in. Sentry runs with a stubbed transport and is detached afterwards (the
 * `sentry-worker-issue.test.ts` harness); `initSentry()` is not used, because
 * its latch has no reset. The request path's own capture sits behind that
 * latch, so its absence is proven by its log line, "Unhandled request error",
 * which it is always written beside.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import type { ErrorEvent } from "@sentry/bun";
import * as Sentry from "@sentry/bun";
import type Redis from "ioredis";
import { getTestPool, isDbReachable, type PgPool } from "../../../__tests__/setup.ts";
import { createChatEventBus } from "../../../agent/chat-event-bus.ts";
import { createAgentSessionStore } from "../../../agent/session.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import { withErrorHandler } from "../../middleware/error-handler.ts";
import { createManualCompactionPolicy } from "../agent-compact-policy.ts";
import { createAgentCompactHandler } from "../agent-message.ts";

const DB_AVAILABLE = await isDbReachable();
const OUTAGE_ISSUE = "Studio provider account refused a turn for billing";
const STUDIO_SIDE_BODY = {
  error: "WorkerError",
  code: "COMPACTION_STUDIO_PROVIDER_UNAVAILABLE",
  message:
    "Context compaction is unavailable right now because of a problem on Studio's side. Nothing is wrong with your account. Please try again later.",
  statusCode: 503,
};

/** The exact error the Anthropic SDK raised in production. */
function creditBalanceError(): Error {
  return Anthropic.APIError.generate(
    400,
    {
      type: "error",
      error: {
        type: "invalid_request_error",
        message:
          "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
      },
    },
    undefined,
    new Headers(),
  );
}

/**
 * SET NX EX / TTL / the release script over a map: the commands the cooldown
 * uses. The script's own compare-and-delete is proven against real Redis in
 * `agent-compact-policy.test.ts`; this mirrors it.
 */
function memoryRedis(): Redis {
  const keys = new Map<string, { value: string; seconds: number }>();
  return {
    async call(_command: string, key: string, value: string, _nx: string, _ex: string, seconds: number) {
      if (keys.has(key)) return null;
      keys.set(key, { value, seconds });
      return "OK";
    },
    async ttl(key: string) {
      return keys.get(key)?.seconds ?? -2;
    },
    async eval(_script: string, keyCount: number, ...rest: string[]) {
      const token = rest[keyCount];
      const owned = rest.slice(0, keyCount).filter((name) => keys.get(name)?.value === token);
      for (const name of owned) keys.delete(name);
      return owned.length;
    },
  } as unknown as Redis;
}

/** Log lines (stderr JSON) whose message is one of `messages`. */
function captureLogLines(messages: readonly string[]) {
  const lines: Array<Record<string, unknown>> = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    for (const line of text.split("\n")) {
      if (!messages.some((message) => line.includes(message))) continue;
      lines.push(JSON.parse(line) as Record<string, unknown>);
    }
    return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  return {
    lines,
    restore() {
      process.stderr.write = original;
    },
  };
}

describe.skipIf(!DB_AVAILABLE)("POST /agent/sessions/:id/compact when Studio's provider runs out of credit", () => {
  let pool: PgPool;
  const seeded: Array<{ taskId: string; userId: string; teamId: string }> = [];
  let captured: ErrorEvent[] = [];
  let logs: ReturnType<typeof captureLogLines>;

  beforeAll(async () => {
    pool = await getTestPool();
    Sentry.init({
      dsn: "https://key@example.ingest.sentry.io/1",
      beforeSend: (event) => {
        captured.push(event);
        return null;
      },
      transport: () => ({ send: async () => ({}), flush: async () => true }),
    });
  });

  afterAll(async () => {
    await Sentry.flush(1000);
    Sentry.getGlobalScope().setClient(undefined);
    Sentry.getCurrentScope().setClient(undefined);
    Sentry.getIsolationScope().setClient(undefined);
    for (const { taskId, userId, teamId } of seeded) {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
      await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
      await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    }
  });

  beforeEach(() => {
    captured = [];
    logs = captureLogLines([OUTAGE_ISSUE, "Unhandled request error"]);
  });
  afterEach(() => logs.restore());

  async function fixture(): Promise<{ sessionId: string; ctx: AuthContext }> {
    const teamId = randomUUID();
    const userId = randomUUID();
    const taskId = randomUUID();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'compact-route', $2)`, [
      teamId,
      `compact-route-${teamId}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'compact-route', $3)`,
      [userId, `compact-route-${userId}@test.local`, teamId],
    );
    await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'compact-route', $2, $3)`, [
      taskId,
      teamId,
      userId,
    ]);
    seeded.push({ taskId, userId, teamId });
    const sessionId = randomUUID();
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, provider_session_id)
       VALUES ($1, $2, 'claude', '/tmp/compact-route', 'idle', 'provider-thread-credit')`,
      [sessionId, taskId],
    );
    const store = createAgentSessionStore(pool);
    for (let seq = 1; seq <= 6; seq++) {
      const role = seq % 2 === 1 ? "user" : "assistant";
      await store.appendMessage({
        id: randomUUID(),
        session_id: sessionId,
        seq,
        role,
        message_type: "message",
        content: { type: "message", role, text: `turn ${seq}` },
        parent_id: null,
        subagent_id: null,
        created_at: new Date(),
      });
    }
    const ctx: AuthContext = {
      userId,
      email: "compact-route@example.test",
      name: "compact-route",
      userRole: "user",
      sessionToken: "token",
      teamId,
      teamName: "compact-route",
      teamRole: "member",
    };
    return { sessionId, ctx };
  }

  function mountedRoute(ctx: AuthContext, summarizeError: Error) {
    const outcomes: Array<Record<string, unknown> | undefined> = [];
    let summaries = 0;
    const handler = createAgentCompactHandler(pool, createAgentSessionStore(pool), createChatEventBus(), {
      summarize: async () => {
        summaries += 1;
        throw summarizeError;
      },
      policy: createManualCompactionPolicy({
        redis: memoryRedis(),
        checkQuota: async () => ({
          allowed: true,
          remainingUsd: 100,
          used: 0,
          limit: 100,
          effectiveLimit: 100,
          creditBalance: 0,
          plan: "team",
          teamUsed: 0,
          userCap: null,
          unlimitedBudget: false,
        }),
      }),
      logger: { info: (_message, fields) => outcomes.push(fields) },
    });
    return {
      route: withErrorHandler((req: Request) => handler(req, ctx)),
      outcomes,
      summaries: () => summaries,
    };
  }

  function compactReq(sessionId: string): Request {
    return new Request(`http://test/agent/sessions/${sessionId}/compact`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
  }

  test("answers a typed 503, files the outage once, and lets Try again reach the provider", async () => {
    const { sessionId, ctx } = await fixture();
    const { route, outcomes, summaries } = mountedRoute(ctx, creditBalanceError());

    const first = await route(compactReq(sessionId));
    await Sentry.flush(1000);

    expect(first.status).toBe(503);
    const body = await first.json();
    expect(body).toEqual(STUDIO_SIDE_BODY);
    expect(JSON.stringify(body)).not.toContain("credit balance");
    // One Sentry owner: the outage Issue, and no request-error report beside it.
    expect(captured.map((event) => event.message)).toEqual([OUTAGE_ISSUE]);
    expect(logs.lines.map((line) => line.msg)).toEqual([OUTAGE_ISSUE]);
    expect(outcomes.at(-1)).toMatchObject({
      outcome: "failed",
      reason: "studio_provider_billing_exhausted",
      release_outcome: "released",
    });
    const session = await pool.query<{ status: string; provider_session_id: string | null }>(
      `SELECT status, provider_session_id FROM agent_sessions WHERE id = $1`,
      [sessionId],
    );
    expect(session.rows[0]).toEqual({ status: "idle", provider_session_id: "provider-thread-credit" });

    // Nothing was spent, so the next press is not held by the 60 s cooldown:
    // it asks the provider again and reads the same Studio-side answer.
    const again = await route(compactReq(sessionId));
    expect(again.status).toBe(503);
    expect(await again.json()).toEqual(STUDIO_SIDE_BODY);
    expect(summaries()).toBe(2);
  });

  test("any other summarizer failure keeps the 500, its request report, and the cooldown", async () => {
    const { sessionId, ctx } = await fixture();
    const { route, outcomes, summaries } = mountedRoute(ctx, new Error("socket hang up"));

    const first = await route(compactReq(sessionId));
    await Sentry.flush(1000);

    expect(first.status).toBe(500);
    expect(await first.json()).toMatchObject({ code: "INTERNAL_ERROR" });
    expect(captured.filter((event) => event.message === OUTAGE_ISSUE)).toEqual([]);
    expect(logs.lines.map((line) => line.msg)).toEqual(["Unhandled request error"]);
    expect(outcomes.at(-1)).toMatchObject({ outcome: "failed", reason: "error" });

    const again = await route(compactReq(sessionId));
    expect(again.status).toBe(429);
    expect(await again.json()).toMatchObject({ code: "RATE_LIMITED" });
    expect(summaries()).toBe(1);
  });
});
