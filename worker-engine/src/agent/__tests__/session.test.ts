/**
 * agent/session.ts — DB integration tests.
 *
 * Locks the load-bearing invariants:
 *   * getOrCreate is idempotent for the same task/provider/cwd and starts a
 *     fresh epoch when canonical cwd authority changes.
 *   * setStatus / updateProviderSessionId persist + bump updated_at.
 *   * appendMessage is idempotent on (session_id, seq): replay does not
 *     duplicate. Required for SSE Last-Event-ID resume.
 *   * loadMessages honours afterSeq strictly greater than (seq watermark).
 *   * latestSeq returns 0 for an empty session — newMapContext fallback.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "../../__tests__/setup.ts";
import type { AgentEventEnvelope } from "../../shared/types/events.ts";
import {
  AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION,
  AgentSessionMustReuseMismatchError,
  claimAgentSessionForTurn,
  createAgentSessionStore,
  LAST_MESSAGE_AT_DEBOUNCE_MS,
  PROVIDER_SESSION_CORE_OPTION,
  releaseAgentSessionTurnClaim,
  resetAgentSessionToMessage,
} from "../session.ts";
import { claimNonceFromOptions, finalizeSessionAndTaskWithMessage } from "../session-finalize.ts";

const DB_AVAILABLE = await isDbReachable();
const NUL = String.fromCharCode(0);

// intentionally duplicated: each owned DB test file keeps its pool proxy local.
function withNulRequestId(pool: PgPool, requestId: string): PgPool {
  return new Proxy(pool, {
    get(target, property, receiver) {
      if (property === "connect") {
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(clientTarget, clientProperty, clientReceiver) {
              if (clientProperty === "query") {
                return async (sql: string, params?: unknown[]) => {
                  const nextParams = params ? [...params] : undefined;
                  if (nextParams?.[1] === `${requestId}${NUL}`) nextParams[1] = requestId;
                  const result = await clientTarget.query(sql, nextParams);
                  if (sql.includes("FOR UPDATE") && sql.includes("AS compact_requested_at")) {
                    const row = result.rows[0] as { compact_requested_at?: string } | undefined;
                    if (row?.compact_requested_at === requestId) {
                      row.compact_requested_at = `${requestId}${NUL}`;
                    }
                  }
                  return result;
                };
              }
              const value = Reflect.get(clientTarget, clientProperty, clientReceiver) as unknown;
              return typeof value === "function" ? value.bind(clientTarget) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as PgPool;
}

function failOnceOnTransactionQuery(pool: PgPool, matches: (sql: string) => boolean): PgPool {
  let failed = false;
  return new Proxy(pool, {
    get(target, property, receiver) {
      if (property === "connect") {
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(clientTarget, clientProperty, clientReceiver) {
              if (clientProperty === "query") {
                return async (sql: string, params?: unknown[]) => {
                  if (!failed && matches(sql)) {
                    failed = true;
                    throw new Error("injected terminal transaction failure");
                  }
                  return clientTarget.query(sql, params);
                };
              }
              const value = Reflect.get(clientTarget, clientProperty, clientReceiver) as unknown;
              return typeof value === "function" ? value.bind(clientTarget) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as PgPool;
}

async function seedTask(pool: PgPool): Promise<string> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'st', $2)`, [teamId, `st-${teamId}`]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'st', $3)`, [
    userId,
    `st-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'session test', $2, $3)`, [
    taskId,
    teamId,
    userId,
  ]);
  return taskId;
}

function makeEnvelope(sessionId: string, seq: number, override: Partial<AgentEventEnvelope> = {}): AgentEventEnvelope {
  return {
    id: randomUUID(),
    session_id: sessionId,
    seq,
    role: "assistant",
    message_type: "message",
    content: { type: "message", role: "assistant", text: `msg-${seq}` },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
    ...override,
  };
}

type FakeAttempt = {
  failOn?: string;
  failError?: { code?: string; message?: string };
  currentStatus?: "queued" | "running" | "idle";
  noParent?: boolean;
  claimNonce?: string;
  stringifiedOptions?: boolean;
  released: number;
  rollbacks: number;
  commits: number;
  queries: string[];
};

function makeFinalizeInput(
  sessionId = randomUUID(),
  expectedClaimNonce?: string | null,
  expectedStatus: "queued" | "running" = "running",
) {
  return {
    sessionId,
    taskId: "fake-task",
    status: "interrupted" as const,
    expectedStatus,
    expectedClaimNonce,
    lifecycle: makeEnvelope(sessionId, 0, {
      role: "system",
      message_type: "lifecycle",
      content: { type: "lifecycle", status: "interrupted" },
    }),
  };
}

function makeFinalizeClient(
  attempt: FakeAttempt,
  taskId: string,
): PgPool["connect"] extends (...args: never[]) => infer R ? Awaited<R> : never {
  const parentId = randomUUID();
  const client = {
    async query(sql: string) {
      attempt.queries.push(sql);
      if (attempt.failOn && sql.includes(attempt.failOn)) {
        const error = new Error(attempt.failError?.message ?? "transient query failure") as Error & { code?: string };
        error.code = attempt.failError?.code;
        throw error;
      }
      if (sql === "BEGIN") return { rows: [] };
      if (sql === "COMMIT") {
        attempt.commits++;
        return { rows: [] };
      }
      if (sql === "ROLLBACK") {
        attempt.rollbacks++;
        return { rows: [] };
      }
      if (sql.includes("SELECT id FROM tasks WHERE id = $1 FOR UPDATE")) {
        return { rows: [{ id: taskId }] };
      }
      if (sql.includes("SELECT task_id, status")) {
        return {
          rows: [
            {
              task_id: taskId,
              status: attempt.currentStatus ?? "running",
              provider_options: attempt.claimNonce
                ? attempt.stringifiedOptions
                  ? JSON.stringify({ studio_turn_claim_nonce: attempt.claimNonce })
                  : { studio_turn_claim_nonce: attempt.claimNonce }
                : {},
            },
          ],
        };
      }
      if (sql.includes("COALESCE(MAX(seq)")) {
        return { rows: [{ id: attempt.noParent ? null : parentId, next_seq: attempt.noParent ? 1 : 3 }] };
      }
      if (sql.includes("INSERT INTO agent_messages")) {
        return {
          rows: [
            {
              id: randomUUID(),
              seq: attempt.noParent ? 1 : 3,
              parent_id: attempt.noParent ? null : parentId,
              created_at: new Date(),
            },
          ],
        };
      }
      return { rows: [] };
    },
    release() {
      attempt.released++;
    },
  };
  return client as never;
}

function makeFinalizePool(
  attempts: FakeAttempt[],
  connectFailures: Array<Error & { code?: string }> = [],
  taskId = "fake-task",
): PgPool {
  let connectCalls = 0;
  let attemptIndex = 0;
  return {
    async connect() {
      if (connectFailures[connectCalls]) {
        connectCalls++;
        throw connectFailures[connectCalls - 1];
      }
      connectCalls++;
      const attempt = attempts[attemptIndex++];
      if (!attempt) throw new Error("missing fake attempt");
      return makeFinalizeClient(attempt, taskId);
    },
  } as unknown as PgPool;
}

describe("agent/session — Stop finalization retry contract", () => {
  test("retries a transient pool.connect failure with a fresh client", async () => {
    const attempts: FakeAttempt[] = [{ released: 0, rollbacks: 0, commits: 0, queries: [] }];
    const connectError = Object.assign(new Error("connection failure"), { code: "08006" });
    const result = await finalizeSessionAndTaskWithMessage(
      makeFinalizePool(attempts, [connectError]),
      makeFinalizeInput(),
    );
    expect(result.flipped).toBe(true);
    expect(attempts[0]).toMatchObject({ commits: 1, rollbacks: 0, released: 1 });
    const firstAttempt = attempts[0];
    if (!firstAttempt) throw new Error("missing successful fake attempt");
    const taskLock = firstAttempt.queries.findIndex((sql) =>
      sql.includes("SELECT id FROM tasks WHERE id = $1 FOR UPDATE"),
    );
    const sessionLock = firstAttempt.queries.findIndex((sql) => sql.includes("SELECT task_id, status"));
    expect(taskLock).toBeGreaterThanOrEqual(0);
    expect(sessionLock).toBeGreaterThan(taskLock);
  });

  test("connect exhaustion propagates a DatabaseError without phantom rollback or release", async () => {
    const connectErrors = [1, 2, 3].map((index) => Object.assign(new Error(`connect-${index}`), { code: "08006" }));
    await expect(
      finalizeSessionAndTaskWithMessage(makeFinalizePool([], connectErrors), makeFinalizeInput()),
    ).rejects.toMatchObject({
      name: "DatabaseError",
      code: "DATABASE_ERROR",
    });
  });

  test.each(["08006", "40001", "40P01", "23505"])("retries %s query failure on a fresh transaction", async (code) => {
    const failed: FakeAttempt = {
      failOn: code === "23505" ? "INSERT INTO agent_messages" : "SELECT task_id, status",
      failError: { code },
      released: 0,
      rollbacks: 0,
      commits: 0,
      queries: [],
    };
    const succeeded: FakeAttempt = { released: 0, rollbacks: 0, commits: 0, queries: [] };
    const result = await finalizeSessionAndTaskWithMessage(makeFinalizePool([failed, succeeded]), makeFinalizeInput());
    expect(result.flipped).toBe(true);
    expect(failed).toMatchObject({ commits: 0, rollbacks: 1, released: 1 });
    expect(succeeded).toMatchObject({ commits: 1, rollbacks: 0, released: 1 });
  });

  test("exhaustion rolls back and releases every failed transaction", async () => {
    const attempts = Array.from({ length: 3 }, () => ({
      failOn: "SELECT task_id, status",
      failError: { code: "40001" },
      released: 0,
      rollbacks: 0,
      commits: 0,
      queries: [],
    }));
    await expect(finalizeSessionAndTaskWithMessage(makeFinalizePool(attempts), makeFinalizeInput())).rejects.toThrow(
      /Failed to finalize agent_session/,
    );
    for (const attempt of attempts) expect(attempt).toMatchObject({ commits: 0, rollbacks: 1, released: 1 });
  });

  test("CAS loss leaves successor state untouched and publishes no lifecycle", async () => {
    const attempt: FakeAttempt = { currentStatus: "idle", released: 0, rollbacks: 0, commits: 0, queries: [] };
    const result = await finalizeSessionAndTaskWithMessage(makeFinalizePool([attempt]), makeFinalizeInput());
    expect(result.flipped).toBe(false);
    expect(attempt.queries.some((sql) => sql.includes("INSERT INTO agent_messages"))).toBe(false);
    expect(attempt).toMatchObject({ commits: 1, rollbacks: 0, released: 1 });
  });

  test("terminalizes a session with no user parent and leaves lifecycle parent_id null", async () => {
    const attempt: FakeAttempt = { noParent: true, released: 0, rollbacks: 0, commits: 0, queries: [] };
    const result = await finalizeSessionAndTaskWithMessage(makeFinalizePool([attempt]), makeFinalizeInput());
    expect(result.flipped).toBe(true);
    expect(result.envelope.parent_id).toBeNull();
    expect(attempt).toMatchObject({ commits: 1, rollbacks: 0, released: 1 });
  });

  test("accepts a matching claim nonce from stringified JSONB options", async () => {
    const attempt: FakeAttempt = {
      claimNonce: "claim-a",
      stringifiedOptions: true,
      released: 0,
      rollbacks: 0,
      commits: 0,
      queries: [],
    };
    const result = await finalizeSessionAndTaskWithMessage(
      makeFinalizePool([attempt]),
      makeFinalizeInput(randomUUID(), "claim-a"),
    );
    expect(result.flipped).toBe(true);
    expect(attempt).toMatchObject({ commits: 1, rollbacks: 0, released: 1 });
  });

  test("CAS-fails a queued successor with a different claim nonce", async () => {
    const attempt: FakeAttempt = {
      currentStatus: "queued",
      claimNonce: "claim-b",
      released: 0,
      rollbacks: 0,
      commits: 0,
      queries: [],
    };
    const result = await finalizeSessionAndTaskWithMessage(
      makeFinalizePool([attempt]),
      makeFinalizeInput(randomUUID(), "claim-a", "queued"),
    );
    expect(result.flipped).toBe(false);
    expect(attempt.queries.some((sql) => sql.includes("INSERT INTO agent_messages"))).toBe(false);
    expect(attempt.queries.some((sql) => sql.includes("UPDATE agent_sessions"))).toBe(false);
    expect(attempt.queries.some((sql) => sql.includes("UPDATE tasks"))).toBe(false);
    expect(attempt).toMatchObject({ commits: 1, rollbacks: 0, released: 1 });
  });

  test("allows queued to running observation for the same claim nonce", async () => {
    const attempt: FakeAttempt = {
      currentStatus: "running",
      claimNonce: "claim-a",
      released: 0,
      rollbacks: 0,
      commits: 0,
      queries: [],
    };
    const result = await finalizeSessionAndTaskWithMessage(
      makeFinalizePool([attempt]),
      makeFinalizeInput(randomUUID(), "claim-a", "queued"),
    );
    expect(result.flipped).toBe(true);
    expect(attempt).toMatchObject({ commits: 1, rollbacks: 0, released: 1 });
  });

  test("fail-closes a no-nonce snapshot when a successor claim nonce exists", async () => {
    const attempt: FakeAttempt = {
      currentStatus: "queued",
      claimNonce: "claim-b",
      released: 0,
      rollbacks: 0,
      commits: 0,
      queries: [],
    };
    const result = await finalizeSessionAndTaskWithMessage(
      makeFinalizePool([attempt]),
      makeFinalizeInput(randomUUID(), null, "queued"),
    );
    expect(result.flipped).toBe(false);
    expect(attempt.queries.some((sql) => sql.includes("INSERT INTO agent_messages"))).toBe(false);
    expect(attempt).toMatchObject({ commits: 1, rollbacks: 0, released: 1 });
  });
});

describe("agent/session — append query", () => {
  test("persists each message in one round-trip with the named last_message_at debounce", async () => {
    const queries: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const pool = {
      async query(sql: string, params?: unknown[]) {
        queries.push({ sql, params });
        return { rows: [] };
      },
    } as unknown as PgPool;
    const store = createAgentSessionStore(pool);

    await store.appendMessage(makeEnvelope(randomUUID(), 1));
    await store.appendMessage(makeEnvelope(randomUUID(), 2));

    expect(queries).toHaveLength(2);
    for (const query of queries) {
      expect(query.sql).toContain("eligible_author AS MATERIALIZED");
      expect(query.sql).toContain("inserted AS");
      expect(query.sql).toContain("last_message_at");
      expect(query.params?.at(-2)).toBe(LAST_MESSAGE_AT_DEBOUNCE_MS);
    }
  });
});

describe("agent/session — replay query", () => {
  test("passes an optional LIMIT without changing the unbounded query", async () => {
    const queries: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const pool = {
      async query(sql: string, params?: unknown[]) {
        queries.push({ sql, params });
        return { rows: [] };
      },
    } as unknown as PgPool;
    const store = createAgentSessionStore(pool);
    const sessionId = randomUUID();

    await store.loadMessages(sessionId, 12, 1_000);
    await store.loadMessages(sessionId, 12);

    expect(queries[0]?.sql).toContain("LIMIT $3");
    expect(queries[0]?.params).toEqual([sessionId, 12, 1_000]);
    expect(queries[1]?.sql).not.toContain("LIMIT $3");
    expect(queries[1]?.params).toEqual([sessionId, 12]);
  });
});

describe("agent/session — provider-session provenance query", () => {
  test("stores model and core provenance with a provider thread and removes both when clearing continuity", async () => {
    const queries: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const pool = {
      async query(sql: string, params?: unknown[]) {
        queries.push({ sql, params });
        return { rows: [] };
      },
    } as unknown as PgPool;
    const store = createAgentSessionStore(pool);
    const sessionId = randomUUID();

    await store.updateProviderSessionId(sessionId, "sdk-fable-51", "claude-fable-5-1", "thin");
    await store.updateProviderSessionId(sessionId, null);

    expect(queries[0]?.sql).toContain("jsonb_set");
    expect(queries[0]?.params).toEqual([
      "sdk-fable-51",
      sessionId,
      "studio_provider_session_model",
      "claude-fable-5-1",
      PROVIDER_SESSION_CORE_OPTION,
      "thin",
    ]);
    expect(queries[1]?.sql).toContain("provider_session_id = NULL");
    expect(queries[1]?.sql).toContain("provider_options = COALESCE(provider_options, '{}'::jsonb) - $2 - $3");
    expect(queries[1]?.params).toEqual([sessionId, "studio_provider_session_model", PROVIDER_SESSION_CORE_OPTION]);
  });
});

describe("agent/session — read retry", () => {
  test("getById retries a transient pool connection timeout", async () => {
    let calls = 0;
    const taskId = randomUUID();
    const sessionId = randomUUID();
    const pool = {
      async query() {
        calls++;
        if (calls === 1) throw new Error("timeout exceeded when trying to connect");
        return {
          rows: [
            {
              id: sessionId,
              task_id: taskId,
              provider: "claude",
              provider_session_id: null,
              provider_options: {},
              cwd_path: "/tmp/session-read-retry",
              status: "idle",
              created_at: new Date("2026-08-14T00:00:00Z"),
              updated_at: new Date("2026-08-14T00:00:00Z"),
              last_message_at: null,
              failure_count: 0,
              turn_count: 0,
              requested_model: null,
            },
          ],
        };
      },
    } as unknown as PgPool;

    const session = await createAgentSessionStore(pool).getById(sessionId);

    expect(session).toMatchObject({ id: sessionId, task_id: taskId, status: "idle" });
    expect(calls).toBe(2);
  });
});

describe.skipIf(!DB_AVAILABLE)("agent/session — store", () => {
  let pool: PgPool;
  let store: ReturnType<typeof createAgentSessionStore>;
  let taskId: string;

  beforeAll(async () => {
    pool = await getTestPool();
    store = createAgentSessionStore(pool);
    taskId = await seedTask(pool);
  });

  /** A turn starts the way every claim does: the session runs and the task reads `running`. */
  async function startTurn(sessionId: string) {
    await store.setStatus(sessionId, "running");
    await pool.query(`UPDATE tasks SET status = 'running' WHERE id = $1`, [taskId]);
  }

  afterAll(async () => {
    // CASCADE from tasks clears the session + messages.
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
  });

  test("getOrCreate is idempotent", async () => {
    const a = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-1" });
    const b = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-1" });
    expect(b.id).toBe(a.id); // same row, never two
    expect(b.cwd_path).toBe(a.cwd_path);
  });

  test("a turn that must be the task's first one is refused once the task has a message", async () => {
    // The brief planner's build: the turn may only be the task's first one.
    const freshTaskId = await seedTask(pool);
    try {
      // A task with no turn yet may take it.
      const claim = await claimAgentSessionForTurn(pool, {
        turnId: randomUUID(),
        taskId: freshTaskId,
        provider: "claude",
        cwdPath: "/tmp/first-turn",
        requireFirstTurn: true,
      });
      expect(claim.session.task_id).toBe(freshTaskId);

      // The task now has a running session, so it is no longer on its first
      // turn: another build, or another device's send, may not start it.
      await pool.query(`UPDATE agent_sessions SET status = 'running', turn_count = 1 WHERE id = $1`, [
        claim.session.id,
      ]);
      await expect(
        claimAgentSessionForTurn(pool, {
          turnId: randomUUID(),
          taskId: freshTaskId,
          provider: "claude",
          cwdPath: "/tmp/first-turn",
          requireFirstTurn: true,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT", statusCode: 409 });
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [freshTaskId]);
    }
  });

  test("getOrCreate and transactional claim reject human tasks before session or task mutation", async () => {
    const humanTaskId = await seedTask(pool);
    try {
      await pool.query(`UPDATE tasks SET source = 'human' WHERE id = $1`, [humanTaskId]);

      await expect(
        store.getOrCreate({ taskId: humanTaskId, provider: "claude", cwdPath: "/tmp/human-task" }),
      ).rejects.toMatchObject({ code: "CONFLICT", statusCode: 409 });
      await expect(
        claimAgentSessionForTurn(pool, {
          turnId: randomUUID(),
          taskId: humanTaskId,
          provider: "claude",
          cwdPath: "/tmp/human-task",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT", statusCode: 409 });

      const state = await pool.query<{ status: string; sessions: string }>(
        `SELECT t.status,
                (SELECT COUNT(*)::text FROM agent_sessions s WHERE s.task_id = t.id) AS sessions
           FROM tasks t
          WHERE t.id = $1`,
        [humanTaskId],
      );
      expect(state.rows[0]).toEqual({ status: "draft", sessions: "0" });
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [humanTaskId]);
    }
  });

  test("getOrCreate archives the prior epoch when canonical cwd authority changes", async () => {
    const switchedTaskId = await seedTask(pool);
    try {
      const legacy = await store.getOrCreate({ taskId: switchedTaskId, provider: "claude", cwdPath: "/tmp/legacy" });
      const canonical = await store.getOrCreate({
        taskId: switchedTaskId,
        provider: "claude",
        cwdPath: "/tmp/canonical",
      });
      expect(canonical).toMatchObject({ cwd_path: "/tmp/canonical", status: "idle" });
      expect(canonical.id).not.toBe(legacy.id);
      expect(await store.getById(legacy.id)).toMatchObject({ status: "archived", cwd_path: "/tmp/legacy" });
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [switchedTaskId]);
    }
  });

  test("getById + getByTask resolve the row", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-1" });
    expect((await store.getById(created.id))?.id).toBe(created.id);
    expect((await store.getByTask(taskId))?.id).toBe(created.id);
    expect(await store.getById(randomUUID())).toBeNull();
  });

  test("setStatus persists and bumps updated_at", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-1" });
    const before = created.updated_at;
    // Ensure clock advance even on fast machines.
    await new Promise((r) => setTimeout(r, 5));
    await store.setStatus(created.id, "running");
    const reloaded = await store.getById(created.id);
    expect(reloaded?.status).toBe("running");
    expect(reloaded?.updated_at.getTime()).toBeGreaterThan(before.getTime());
    await store.setStatus(created.id, "idle");
  });

  test("finalizeWithTask atomically records failure, healthy, and unobserved provider health semantics", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-1" });
    await startTurn(created.id);
    await store.finalizeWithTask?.(created.id, taskId, "error", {
      providerObservation: { failureKind: "runtime" },
    });
    const failed = await pool.query<{
      status: string;
      task_status: string;
      provider_observed_at: Date | null;
      provider_operational_failure_kind: string | null;
    }>(
      `SELECT s.status, t.status AS task_status,
              s.provider_observed_at, s.provider_operational_failure_kind
         FROM agent_sessions s JOIN tasks t ON t.id = s.task_id
        WHERE s.id = $1`,
      [created.id],
    );
    const failedAt = failed.rows[0]?.provider_observed_at;
    expect(failed.rows[0]).toMatchObject({
      status: "error",
      task_status: "failed",
      provider_operational_failure_kind: "runtime",
    });
    expect(failedAt).toBeInstanceOf(Date);

    await new Promise((resolve) => setTimeout(resolve, 5));
    await startTurn(created.id);
    await store.finalizeWithTask?.(created.id, taskId, "idle", {
      providerObservation: { failureKind: null },
    });
    const healthy = await pool.query<{
      provider_observed_at: Date;
      provider_operational_failure_kind: string | null;
    }>(
      `SELECT provider_observed_at, provider_operational_failure_kind
         FROM agent_sessions WHERE id = $1`,
      [created.id],
    );
    expect(healthy.rows[0]?.provider_operational_failure_kind).toBeNull();
    expect(healthy.rows[0]?.provider_observed_at.getTime()).toBeGreaterThan(failedAt?.getTime() ?? 0);

    await store.finalizeWithTask?.(created.id, taskId, "error");
    const unobserved = await pool.query<{
      provider_observed_at: Date;
      provider_operational_failure_kind: string | null;
    }>(
      `SELECT provider_observed_at, provider_operational_failure_kind
         FROM agent_sessions WHERE id = $1`,
      [created.id],
    );
    expect(unobserved.rows[0]).toEqual(healthy.rows[0]);
  });

  test("finalizeWithTaskAndMessage commits the Stop marker with parent and next sequence", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-1" });
    await startTurn(created.id);
    const parentId = randomUUID();
    await store.appendMessage({
      id: parentId,
      session_id: created.id,
      seq: 1,
      role: "user",
      message_type: "message",
      content: { type: "message", role: "user", text: "stop me" },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    });
    const lifecycle: AgentEventEnvelope = {
      id: randomUUID(),
      session_id: created.id,
      seq: 0,
      role: "system",
      message_type: "lifecycle",
      content: { type: "lifecycle", status: "interrupted" },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    };
    const result = await store.finalizeWithTaskAndMessage?.(created.id, taskId, "interrupted", lifecycle, {
      expectedStatus: "running",
    });
    expect(result?.flipped).toBe(true);
    const row = await pool.query<{ status: string; task_status: string; seq: number; parent_id: string }>(
      `SELECT s.status, t.status AS task_status, am.seq, am.parent_id FROM agent_sessions s JOIN tasks t ON t.id=s.task_id JOIN agent_messages am ON am.id=$2 WHERE s.id=$1`,
      [created.id, lifecycle.id],
    );
    expect(row.rows[0]).toMatchObject({
      status: "interrupted",
      task_status: "review",
      seq: "2",
      parent_id: parentId,
    });
  });

  test("finalizeWithTaskAndMessage binds the newest user parent and global max sequence", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-1" });
    await store.setStatus(created.id, "running");
    const firstUserId = randomUUID();
    const newestUserId = randomUUID();
    await store.appendMessage({
      id: firstUserId,
      session_id: created.id,
      seq: 1,
      role: "user",
      message_type: "message",
      content: { type: "message", role: "user", text: "first" },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    });
    await store.appendMessage({
      id: randomUUID(),
      session_id: created.id,
      seq: 2,
      role: "assistant",
      message_type: "message",
      content: { type: "message", role: "assistant", text: "reply" },
      parent_id: firstUserId,
      subagent_id: null,
      created_at: new Date(),
    });
    await store.appendMessage({
      id: newestUserId,
      session_id: created.id,
      seq: 3,
      role: "user",
      message_type: "message",
      content: { type: "message", role: "user", text: "newest" },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    });
    const lifecycle = makeEnvelope(created.id, 0, {
      role: "system",
      message_type: "lifecycle",
      content: { type: "lifecycle", status: "interrupted" },
    });
    const result = await store.finalizeWithTaskAndMessage?.(created.id, taskId, "interrupted", lifecycle, {
      expectedStatus: "running",
    });
    expect(result?.flipped).toBe(true);
    const row = await pool.query<{ seq: number; parent_id: string }>(
      `SELECT seq, parent_id FROM agent_messages WHERE id = $1`,
      [lifecycle.id],
    );
    expect(row.rows[0]).toMatchObject({ seq: "4", parent_id: newestUserId });
  });

  test("finalizeWithTaskAndMessage terminalizes a session with no user messages", async () => {
    const isolatedTaskId = await seedTask(pool);
    try {
      const created = await store.getOrCreate({ taskId: isolatedTaskId, provider: "claude", cwdPath: "/tmp/no-user" });
      await store.setStatus(created.id, "running");
      const lifecycle = makeEnvelope(created.id, 0, {
        role: "system",
        message_type: "lifecycle",
        content: { type: "lifecycle", status: "interrupted" },
      });
      const result = await store.finalizeWithTaskAndMessage?.(created.id, isolatedTaskId, "interrupted", lifecycle, {
        expectedStatus: "running",
      });
      expect(result?.flipped).toBe(true);
      const row = await pool.query<{ seq: number; parent_id: string | null }>(
        `SELECT seq, parent_id FROM agent_messages WHERE id = $1`,
        [lifecycle.id],
      );
      expect(row.rows[0]).toMatchObject({ seq: "1", parent_id: null });
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [isolatedTaskId]);
    }
  });

  test("claimAgentSessionForTurn marks the session queued at claim and reports busy claims", async () => {
    const claimedTaskId = await seedTask(pool);
    try {
      // Seeded tasks default to `draft`; the claim must lift them to `running`.
      const draftRow = await pool.query<{ status: string }>(`SELECT status FROM tasks WHERE id = $1`, [claimedTaskId]);
      expect(draftRow.rows[0]?.status).toBe("draft");

      const first = await claimAgentSessionForTurn(pool, {
        turnId: randomUUID(),
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/claimed-agent-1",
      });
      expect(first.alreadyRunning).toBe(false);
      // P1-5: the claim is the API-level double-submit lock, but the work
      // hasn't started — the worker flips queued→running on pickup. So the
      // claimed status is `queued`, NOT `running` (which previously made a
      // job waiting in the queue look like it was actively executing).
      expect(first.session.status).toBe("queued");
      // P1-6: the task status still mirrors an in-progress session (`running`)
      // instead of being stranded at `draft` — a queued turn is in progress.
      const claimedRow = await pool.query<{ status: string }>(`SELECT status FROM tasks WHERE id = $1`, [
        claimedTaskId,
      ]);
      expect(claimedRow.rows[0]?.status).toBe("running");

      // P1-5: a second turn submitted while the first is still queued (worker
      // hasn't picked it up yet) must STILL be rejected as in-flight, or the
      // user could double-enqueue the same task.
      const second = await claimAgentSessionForTurn(pool, {
        turnId: randomUUID(),
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/claimed-agent-1",
      });
      expect(second.alreadyRunning).toBe(true);
      expect(second.session.id).toBe(first.session.id);
      expect((await store.getById(first.session.id))?.cwd_path).toBe("/tmp/claimed-agent-1");
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [claimedTaskId]);
    }
  });

  test("resets only unsafe Fable 5.1 downgrade threads and release restores exact provider continuity", async () => {
    const transitions: Array<{ previous: string; next: string | undefined; reset: boolean }> = [
      { previous: "claude-fable-5-1", next: "claude-fable-5", reset: true },
      { previous: "claude-fable-5-1", next: "claude-opus-5", reset: true },
      { previous: "claude-fable-5-1", next: "claude-sonnet-5", reset: true },
      { previous: "claude-fable-5-1", next: "claude-haiku-4-5", reset: true },
      { previous: "claude-fable-5-1", next: "claude-fable-5-1", reset: false },
      { previous: "claude-fable-5", next: "claude-fable-5-1", reset: false },
      { previous: "claude-fable-5-1", next: undefined, reset: false },
    ];

    for (const [index, transition] of transitions.entries()) {
      const transitionTaskId = await seedTask(pool);
      try {
        const existing = await store.getOrCreate({
          taskId: transitionTaskId,
          provider: "claude",
          cwdPath: `/tmp/fable-transition-${index}`,
        });
        const priorOptions = {
          preserve: `transition-${index}`,
          studio_provider_session_model: transition.previous,
        };
        await pool.query(
          `UPDATE agent_sessions
              SET requested_model = $2,
                  provider_session_id = 'provider-thread-before-transition',
                  provider_options = $3::jsonb
            WHERE id = $1`,
          [existing.id, transition.previous, JSON.stringify(priorOptions)],
        );

        const claim = await claimAgentSessionForTurn(pool, {
          turnId: randomUUID(),
          taskId: transitionTaskId,
          provider: "claude",
          cwdPath: `/tmp/fable-transition-${index}`,
          requestedModel: transition.next,
        });
        if (claim.alreadyRunning) throw new Error("expected a releasable transition claim");

        expect(claim.session.provider_session_id).toBe(transition.reset ? null : "provider-thread-before-transition");
        expect(claim.session.provider_options.preserve).toBe(`transition-${index}`);
        expect(claim.session.provider_options.studio_provider_session_model).toBe(
          transition.reset ? undefined : transition.previous,
        );

        expect(await releaseAgentSessionTurnClaim(pool, claim.releaseToken)).toEqual({ released: true });
        expect(await store.getById(existing.id)).toMatchObject({
          provider_session_id: "provider-thread-before-transition",
          provider_options: priorOptions,
        });
      } finally {
        await pool.query(`DELETE FROM tasks WHERE id = $1`, [transitionTaskId]);
      }
    }
  });

  test("claimAgentSessionForTurn treats an already-running session as in-flight (busy)", async () => {
    const claimedTaskId = await seedTask(pool);
    try {
      const first = await claimAgentSessionForTurn(pool, {
        turnId: randomUUID(),
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/claimed-running-1",
      });
      // Simulate the worker picking up the queued turn and starting work.
      await store.setStatus(first.session.id, "running");

      const second = await claimAgentSessionForTurn(pool, {
        turnId: randomUUID(),
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/claimed-running-1",
        mustReuseSessionId: first.session.id,
      });
      expect(second.alreadyRunning).toBe(true);
      expect(second.session.id).toBe(first.session.id);
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [claimedTaskId]);
    }
  });

  test("mustReuseSessionId rejects exhausted replacement under the claim locks without mutating topology", async () => {
    const claimedTaskId = await seedTask(pool);
    try {
      const exhausted = await store.getOrCreate({
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/must-reuse-exhausted",
      });
      await pool.query(
        `UPDATE agent_sessions
            SET status = 'error',
                failure_count = 3,
                turn_count = 6,
                provider_session_id = 'must-reuse-provider-thread',
                provider_options = '{"preserve":"must-reuse"}'::jsonb
          WHERE id = $1`,
        [exhausted.id],
      );
      await pool.query(`UPDATE tasks SET status = 'failed' WHERE id = $1`, [claimedTaskId]);

      expect(
        claimAgentSessionForTurn(pool, {
          turnId: randomUUID(),
          taskId: claimedTaskId,
          provider: "claude",
          cwdPath: "/tmp/must-reuse-rejected",
          mustReuseSessionId: exhausted.id,
        }),
      ).rejects.toBeInstanceOf(AgentSessionMustReuseMismatchError);

      const topology = await pool.query<{
        id: string;
        session_status: string;
        task_status: string;
        failure_count: number;
        turn_count: number;
        provider_session_id: string | null;
        provider_options: Record<string, unknown>;
      }>(
        `SELECT s.id,
                s.status AS session_status,
                t.status AS task_status,
                s.failure_count,
                s.turn_count,
                s.provider_session_id,
                s.provider_options
           FROM agent_sessions s
           JOIN tasks t ON t.id = s.task_id
          WHERE s.task_id = $1`,
        [claimedTaskId],
      );
      expect(topology.rows).toEqual([
        {
          id: exhausted.id,
          session_status: "error",
          task_status: "failed",
          failure_count: 3,
          turn_count: 6,
          provider_session_id: "must-reuse-provider-thread",
          provider_options: { preserve: "must-reuse" },
        },
      ]);
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [claimedTaskId]);
    }
  });

  test("mustReuseSessionId rejects a different terminal active session without mutating either lifecycle", async () => {
    const claimedTaskId = await seedTask(pool);
    try {
      const active = await store.getOrCreate({
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/must-reuse-wrong-id",
      });
      await pool.query(`UPDATE tasks SET status = 'review' WHERE id = $1`, [claimedTaskId]);

      expect(
        claimAgentSessionForTurn(pool, {
          turnId: randomUUID(),
          taskId: claimedTaskId,
          provider: "claude",
          cwdPath: "/tmp/must-reuse-wrong-id-rejected",
          mustReuseSessionId: randomUUID(),
        }),
      ).rejects.toBeInstanceOf(AgentSessionMustReuseMismatchError);

      const topology = await pool.query<{ id: string; session_status: string; task_status: string }>(
        `SELECT s.id, s.status AS session_status, t.status AS task_status
           FROM agent_sessions s
           JOIN tasks t ON t.id = s.task_id
          WHERE s.task_id = $1`,
        [claimedTaskId],
      );
      expect(topology.rows).toEqual([{ id: active.id, session_status: "idle", task_status: "review" }]);
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [claimedTaskId]);
    }
  });

  test("claimAgentSessionForTurn archives an exhausted same-provider error session and claims a fresh row", async () => {
    const claimedTaskId = await seedTask(pool);
    try {
      const exhausted = await store.getOrCreate({
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/exhausted-before",
      });
      await pool.query(
        `UPDATE agent_sessions
            SET status = 'error',
                failure_count = 3,
                turn_count = 7,
                provider_session_id = 'provider-thread-exhausted',
                provider_options = '{"preserve":"old-state"}'::jsonb
          WHERE id = $1`,
        [exhausted.id],
      );

      const claim = await claimAgentSessionForTurn(pool, {
        turnId: randomUUID(),
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/exhausted-after",
      });

      expect(claim.alreadyRunning).toBe(false);
      expect(claim.session.id).not.toBe(exhausted.id);
      expect(claim.session).toMatchObject({
        provider: "claude",
        status: "queued",
        failure_count: 0,
        turn_count: 0,
        provider_session_id: null,
      });
      expect(await store.getById(exhausted.id)).toMatchObject({
        status: "archived",
        failure_count: 3,
        turn_count: 7,
        provider_session_id: "provider-thread-exhausted",
        provider_options: { preserve: "old-state" },
      });
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [claimedTaskId]);
    }
  });

  test("claimAgentSessionForTurn starts a fresh epoch when canonical cwd authority changes", async () => {
    const claimedTaskId = await seedTask(pool);
    try {
      const recoverable = await store.getOrCreate({
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/recoverable-before",
      });
      await pool.query(
        `UPDATE agent_sessions
            SET status = 'error',
                failure_count = 2,
                turn_count = 4,
                provider_session_id = 'provider-thread-recoverable'
          WHERE id = $1`,
        [recoverable.id],
      );

      const claim = await claimAgentSessionForTurn(pool, {
        turnId: randomUUID(),
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/recoverable-after",
      });

      expect(claim.alreadyRunning).toBe(false);
      expect(claim.session).toMatchObject({
        status: "queued",
        cwd_path: "/tmp/recoverable-after",
        failure_count: 0,
        turn_count: 0,
        provider_session_id: null,
      });
      expect(claim.session.id).not.toBe(recoverable.id);
      expect(await store.getById(recoverable.id)).toMatchObject({
        status: "archived",
        cwd_path: "/tmp/recoverable-before",
      });
      const sessions = await pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM agent_sessions WHERE task_id = $1`,
        [claimedTaskId],
      );
      expect(sessions.rows[0]?.count).toBe("2");
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [claimedTaskId]);
    }
  });

  test("concurrent exhausted-session claims create exactly one fresh active session", async () => {
    const claimedTaskId = await seedTask(pool);
    try {
      const exhausted = await store.getOrCreate({
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/concurrent-exhausted-before",
      });
      await pool.query(`UPDATE agent_sessions SET status = 'error', failure_count = 3 WHERE id = $1`, [exhausted.id]);

      const [first, second] = await Promise.all([
        claimAgentSessionForTurn(pool, {
          turnId: randomUUID(),
          taskId: claimedTaskId,
          provider: "claude",
          cwdPath: "/tmp/concurrent-exhausted-after",
        }),
        claimAgentSessionForTurn(pool, {
          turnId: randomUUID(),
          taskId: claimedTaskId,
          provider: "claude",
          cwdPath: "/tmp/concurrent-exhausted-after",
        }),
      ]);

      expect([first.alreadyRunning, second.alreadyRunning].sort()).toEqual([false, true]);
      expect(first.session.id).toBe(second.session.id);
      expect(first.session.id).not.toBe(exhausted.id);
      const sessions = await pool.query<{ id: string; status: string }>(
        `SELECT id, status FROM agent_sessions WHERE task_id = $1 ORDER BY created_at`,
        [claimedTaskId],
      );
      expect(sessions.rows).toEqual([
        { id: exhausted.id, status: "archived" },
        { id: first.session.id, status: "queued" },
      ]);
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [claimedTaskId]);
    }
  });

  test("exhausted-session replacement rolls back the archive when the fresh insert fails", async () => {
    const claimedTaskId = await seedTask(pool);
    try {
      const exhausted = await store.getOrCreate({
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/exhausted-rollback-before",
      });
      await pool.query(
        `UPDATE agent_sessions
            SET status = 'error',
                failure_count = 3,
                provider_session_id = 'provider-thread-rollback'
          WHERE id = $1`,
        [exhausted.id],
      );
      const failingPool = new Proxy(pool, {
        get(target, property, receiver) {
          if (property === "connect") {
            return async () => {
              const client = await target.connect();
              return new Proxy(client, {
                get(clientTarget, clientProperty, clientReceiver) {
                  if (clientProperty === "query") {
                    return async (sql: string, params?: unknown[]) => {
                      if (sql.includes("INSERT INTO agent_sessions"))
                        throw new Error("injected session insert failure");
                      return clientTarget.query(sql, params);
                    };
                  }
                  const value = Reflect.get(clientTarget, clientProperty, clientReceiver) as unknown;
                  return typeof value === "function" ? value.bind(clientTarget) : value;
                },
              });
            };
          }
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as PgPool;

      expect(
        claimAgentSessionForTurn(failingPool, {
          turnId: randomUUID(),
          taskId: claimedTaskId,
          provider: "claude",
          cwdPath: "/tmp/exhausted-rollback-after",
        }),
      ).rejects.toThrow("Failed to claim agent_session turn");

      const sessions = await pool.query<{
        id: string;
        status: string;
        failure_count: number;
        provider_session_id: string | null;
      }>(
        `SELECT id, status, failure_count, provider_session_id
           FROM agent_sessions
          WHERE task_id = $1`,
        [claimedTaskId],
      );
      expect(sessions.rows).toEqual([
        {
          id: exhausted.id,
          status: "error",
          failure_count: 3,
          provider_session_id: "provider-thread-rollback",
        },
      ]);
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [claimedTaskId]);
    }
  });

  test("exhausted-session replacement expires pending compaction with an honest reason", async () => {
    const claimedTaskId = await seedTask(pool);
    const requestId = "2026-07-28T19:20:21.123456Z";
    try {
      const exhausted = await store.getOrCreate({
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/exhausted-compaction-before",
      });
      await pool.query(
        `UPDATE agent_sessions
            SET status = 'error',
                failure_count = 3,
                compact_requested_at = $2::timestamptz
          WHERE id = $1`,
        [exhausted.id, requestId],
      );

      const claim = await claimAgentSessionForTurn(pool, {
        turnId: randomUUID(),
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/exhausted-compaction-after",
      });

      expect(claim.expiredCompactionEvent?.content).toEqual({
        type: "error",
        message: "Scheduled context compaction expired because the failed session reached its retry limit.",
        recoverable: true,
        code: "context_compaction_expired",
        requestId,
        reason: "session_archived",
        turnContinued: true,
      });
      expect(claim.expiredCompactionEvent?.content).not.toMatchObject({ reason: "provider_changed" });
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [claimedTaskId]);
    }
  });

  test("release restores exact session/task lifecycle after message persistence and preserves unrelated options", async () => {
    expect(AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION).toBe("studio_turn_claim_nonce");
    const claimedTaskId = await seedTask(pool);
    try {
      const existing = await store.getOrCreate({
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/release-after-append",
      });
      await pool.query(
        `UPDATE agent_sessions
            SET provider_options = $2::jsonb,
                status = 'idle'
          WHERE id = $1`,
        [
          existing.id,
          JSON.stringify({
            unrelated: "keep-me",
            workspace_seed_state: { version: 1 },
            context_compaction: { deferred: true },
          }),
        ],
      );
      await pool.query(`UPDATE tasks SET status = 'review' WHERE id = $1`, [claimedTaskId]);

      const claim = await claimAgentSessionForTurn(pool, {
        turnId: randomUUID(),
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/release-after-append",
      });
      if (claim.alreadyRunning) throw new Error("expected a releasable claim");
      const claimedOptions = await pool.query<{ provider_options: Record<string, unknown> }>(
        `SELECT provider_options FROM agent_sessions WHERE id = $1`,
        [claim.session.id],
      );
      expect(claimedOptions.rows[0]?.provider_options).toMatchObject({
        unrelated: "keep-me",
        workspace_seed_state: { version: 1 },
        context_compaction: { deferred: true },
        [AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION]: claim.releaseToken.claimNonce,
      });

      // appendMessage updates the session recency timestamp. Claim ownership
      // must remain releasable because the nonce is independent of recency.
      await store.appendMessage(makeEnvelope(claim.session.id, 1));
      expect(await releaseAgentSessionTurnClaim(pool, claim.releaseToken)).toEqual({ released: true });

      const restored = await pool.query<{
        session_status: string;
        task_status: string;
        provider_options: Record<string, unknown>;
      }>(
        `SELECT s.status AS session_status, t.status AS task_status, s.provider_options
           FROM agent_sessions s
           JOIN tasks t ON t.id = s.task_id
          WHERE s.id = $1`,
        [claim.session.id],
      );
      expect(restored.rows[0]).toEqual({
        session_status: "idle",
        task_status: "review",
        provider_options: {
          unrelated: "keep-me",
          workspace_seed_state: { version: 1 },
          context_compaction: { deferred: true },
        },
      });
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [claimedTaskId]);
    }
  });

  test("release can remove only the failed route turn before restoring lifecycle", async () => {
    const claimedTaskId = await seedTask(pool);
    try {
      const existing = await store.getOrCreate({
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/release-failed-route-turn",
      });
      await store.appendMessage(makeEnvelope(existing.id, 1));
      await pool.query(`UPDATE tasks SET status = 'review' WHERE id = $1`, [claimedTaskId]);

      const claim = await claimAgentSessionForTurn(pool, {
        turnId: randomUUID(),
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/release-failed-route-turn",
      });
      if (claim.alreadyRunning) throw new Error("expected a releasable claim");
      await store.appendMessage(makeEnvelope(claim.session.id, 2));
      await store.appendMessage(makeEnvelope(claim.session.id, 3));

      expect(
        await releaseAgentSessionTurnClaim(pool, claim.releaseToken, {
          fromMessageSeq: 2,
        }),
      ).toEqual({ released: true });
      expect((await store.loadMessages(claim.session.id)).map((message) => message.seq)).toEqual([1]);
      expect((await store.getById(claim.session.id))?.status).toBe("idle");
      const task = await pool.query<{ status: string }>(`SELECT status FROM tasks WHERE id = $1`, [claimedTaskId]);
      expect(task.rows[0]?.status).toBe("review");
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [claimedTaskId]);
    }
  });

  test("release cannot clobber a worker-started turn or a later queued claim", async () => {
    const claimedTaskId = await seedTask(pool);
    try {
      const workerClaim = await claimAgentSessionForTurn(pool, {
        turnId: randomUUID(),
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/release-worker-start",
      });
      if (workerClaim.alreadyRunning) throw new Error("expected a releasable worker claim");
      await store.setStatus(workerClaim.session.id, "running");
      expect(await releaseAgentSessionTurnClaim(pool, workerClaim.releaseToken)).toEqual({ released: false });

      const workerState = await pool.query<{ session_status: string; task_status: string }>(
        `SELECT s.status AS session_status, t.status AS task_status
           FROM agent_sessions s
           JOIN tasks t ON t.id = s.task_id
          WHERE s.id = $1`,
        [workerClaim.session.id],
      );
      expect(workerState.rows[0]).toEqual({ session_status: "running", task_status: "running" });

      await store.setStatus(workerClaim.session.id, "idle");
      const laterClaim = await claimAgentSessionForTurn(pool, {
        turnId: randomUUID(),
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/release-later-claim",
      });
      if (laterClaim.alreadyRunning) throw new Error("expected a later releasable claim");
      expect(laterClaim.releaseToken.claimNonce).not.toBe(workerClaim.releaseToken.claimNonce);
      expect(await releaseAgentSessionTurnClaim(pool, workerClaim.releaseToken)).toEqual({ released: false });

      const laterState = await pool.query<{ session_status: string; task_status: string }>(
        `SELECT s.status AS session_status, t.status AS task_status
           FROM agent_sessions s
           JOIN tasks t ON t.id = s.task_id
          WHERE s.id = $1`,
        [laterClaim.session.id],
      );
      expect(laterState.rows[0]).toEqual({ session_status: "queued", task_status: "running" });
      expect(await releaseAgentSessionTurnClaim(pool, laterClaim.releaseToken)).toEqual({ released: true });
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [claimedTaskId]);
    }
  });

  test("claimAgentSessionForTurn treats manual compaction as in-flight without mutating the claim", async () => {
    const claimedTaskId = await seedTask(pool);
    try {
      const first = await claimAgentSessionForTurn(pool, {
        turnId: randomUUID(),
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/claimed-compacting-1",
      });
      const claimToken = randomUUID();
      await pool.query(
        `UPDATE agent_sessions
            SET status = 'compacting',
                compaction_claim_token = $2
          WHERE id = $1`,
        [first.session.id, claimToken],
      );

      const second = await claimAgentSessionForTurn(pool, {
        turnId: randomUUID(),
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/claimed-compacting-1",
      });
      const stored = await pool.query<{ status: string; compaction_claim_token: string }>(
        `SELECT status, compaction_claim_token::text FROM agent_sessions WHERE id = $1`,
        [first.session.id],
      );

      expect(second.alreadyRunning).toBe(true);
      expect(second.session.status).toBe("compacting");
      expect(stored.rows[0]).toEqual({ status: "compacting", compaction_claim_token: claimToken });
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [claimedTaskId]);
    }
  });

  test("provider switch serializes literal-NUL expiry content and archives atomically", async () => {
    const claimedTaskId = await seedTask(pool);
    const requestId = "2026-07-27T12:34:56.123456Z";
    try {
      const first = await claimAgentSessionForTurn(pool, {
        turnId: randomUUID(),
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/provider-switch-before",
      });
      await pool.query(
        `UPDATE agent_sessions
            SET status = 'idle',
                compact_requested_at = $2::timestamptz
          WHERE id = $1`,
        [first.session.id, requestId],
      );

      const switched = await claimAgentSessionForTurn(withNulRequestId(pool, requestId), {
        turnId: randomUUID(),
        taskId: claimedTaskId,
        provider: "codex",
        cwdPath: "/tmp/provider-switch-after",
      });
      const oldSession = await pool.query<{ status: string; request_id: string | null }>(
        `SELECT status,
                CASE WHEN compact_requested_at IS NULL THEN NULL
                     ELSE to_char(
                       compact_requested_at AT TIME ZONE 'UTC',
                       'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                     )
                END AS request_id
           FROM agent_sessions
          WHERE id = $1`,
        [first.session.id],
      );
      const storedEvent = await pool.query<{
        id: string;
        session_id: string;
        seq: string | number;
        role: string;
        message_type: string;
        content: unknown;
        parent_id: string | null;
        subagent_id: string | null;
        created_at: Date;
      }>(
        `SELECT id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at
           FROM agent_messages
          WHERE session_id = $1
            AND message_type = 'error'`,
        [first.session.id],
      );

      expect(switched.alreadyRunning).toBe(false);
      expect(switched.session.provider).toBe("codex");
      expect(switched.session.status).toBe("queued");
      expect(oldSession.rows[0]).toEqual({ status: "archived", request_id: null });
      expect(storedEvent.rows).toHaveLength(1);
      expect(switched.expiredCompactionEvent as unknown).toEqual({
        ...storedEvent.rows[0],
        seq: Number(storedEvent.rows[0]?.seq),
      });
      expect(switched.expiredCompactionEvent?.content).toEqual({
        type: "error",
        message: "Scheduled context compaction expired because the conversation provider changed.",
        recoverable: true,
        code: "context_compaction_expired",
        requestId,
        reason: "provider_changed",
        turnContinued: true,
      });
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [claimedTaskId]);
    }
  });

  test("releasing a replacement claim preserves the archived provider and durable compaction expiry", async () => {
    const claimedTaskId = await seedTask(pool);
    const requestId = "2026-07-27T13:14:15.123456Z";
    try {
      const first = await claimAgentSessionForTurn(pool, {
        turnId: randomUUID(),
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/provider-release-before",
      });
      await pool.query(
        `UPDATE agent_sessions
            SET status = 'idle',
                compact_requested_at = $2::timestamptz
          WHERE id = $1`,
        [first.session.id, requestId],
      );
      await pool.query(`UPDATE tasks SET status = 'review' WHERE id = $1`, [claimedTaskId]);

      const replacement = await claimAgentSessionForTurn(pool, {
        turnId: randomUUID(),
        taskId: claimedTaskId,
        provider: "codex",
        cwdPath: "/tmp/provider-release-after",
      });
      if (replacement.alreadyRunning) throw new Error("expected a releasable replacement claim");
      expect(replacement.expiredCompactionEvent?.content).toMatchObject({
        type: "error",
        code: "context_compaction_expired",
        requestId,
      });
      expect(await releaseAgentSessionTurnClaim(pool, replacement.releaseToken)).toEqual({ released: true });

      const state = await pool.query<{
        provider: string;
        status: string;
        compact_requested_at: Date | null;
      }>(
        `SELECT provider, status, compact_requested_at
           FROM agent_sessions
          WHERE task_id = $1
          ORDER BY created_at`,
        [claimedTaskId],
      );
      const task = await pool.query<{ status: string }>(`SELECT status FROM tasks WHERE id = $1`, [claimedTaskId]);
      const expiryCount = await pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
           FROM agent_messages
          WHERE session_id = $1
            AND message_type = 'error'`,
        [first.session.id],
      );
      expect(state.rows).toEqual([
        { provider: "claude", status: "archived", compact_requested_at: null },
        { provider: "codex", status: "idle", compact_requested_at: null },
      ]);
      expect(task.rows[0]?.status).toBe("review");
      expect(expiryCount.rows[0]?.count).toBe("1");
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [claimedTaskId]);
    }
  });

  test("provider-switch expiry failure rolls back the archive, token clear, and replacement session", async () => {
    const claimedTaskId = await seedTask(pool);
    const requestId = "2026-07-27T12:34:56.654321Z";
    try {
      const first = await claimAgentSessionForTurn(pool, {
        turnId: randomUUID(),
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/provider-switch-rollback-before",
      });
      await pool.query(
        `UPDATE agent_sessions
            SET status = 'idle',
                compact_requested_at = $2::timestamptz
          WHERE id = $1`,
        [first.session.id, requestId],
      );
      const failingPool = new Proxy(pool, {
        get(target, property, receiver) {
          if (property === "connect") {
            return async () => {
              const client = await target.connect();
              return new Proxy(client, {
                get(clientTarget, clientProperty, clientReceiver) {
                  if (clientProperty === "query") {
                    return async (sql: string, params?: unknown[]) => {
                      if (sql.includes("INSERT INTO agent_messages")) throw new Error("injected expiry failure");
                      return clientTarget.query(sql, params);
                    };
                  }
                  const value = Reflect.get(clientTarget, clientProperty, clientReceiver) as unknown;
                  return typeof value === "function" ? value.bind(clientTarget) : value;
                },
              });
            };
          }
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as PgPool;

      expect(
        claimAgentSessionForTurn(failingPool, {
          turnId: randomUUID(),
          taskId: claimedTaskId,
          provider: "codex",
          cwdPath: "/tmp/provider-switch-rollback-after",
        }),
      ).rejects.toThrow("Failed to claim agent_session turn");

      const sessions = await pool.query<{ provider: string; status: string; request_id: string | null }>(
        `SELECT provider,
                status,
                CASE WHEN compact_requested_at IS NULL THEN NULL
                     ELSE to_char(
                       compact_requested_at AT TIME ZONE 'UTC',
                       'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                     )
                END AS request_id
           FROM agent_sessions
          WHERE task_id = $1
          ORDER BY created_at`,
        [claimedTaskId],
      );
      const errors = await pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
           FROM agent_messages
          WHERE session_id = $1
            AND message_type = 'error'`,
        [first.session.id],
      );
      expect(sessions.rows).toEqual([{ provider: "claude", status: "idle", request_id: requestId }]);
      expect(errors.rows[0]?.count).toBe("0");
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [claimedTaskId]);
    }
  });

  test("getOrCreate provider switch uses the same atomic deferred-expiry contract", async () => {
    const claimedTaskId = await seedTask(pool);
    const requestId = "2026-07-27T12:34:56.111222Z";
    try {
      const oldSession = await store.getOrCreate({
        taskId: claimedTaskId,
        provider: "claude",
        cwdPath: "/tmp/get-or-create-before",
      });
      await pool.query(`UPDATE agent_sessions SET compact_requested_at = $2::timestamptz WHERE id = $1`, [
        oldSession.id,
        requestId,
      ]);
      const replacement = await store.getOrCreate({
        taskId: claimedTaskId,
        provider: "codex",
        cwdPath: "/tmp/get-or-create-after",
      });
      const oldState = await pool.query<{ status: string; compact_requested_at: Date | null }>(
        `SELECT status, compact_requested_at FROM agent_sessions WHERE id = $1`,
        [oldSession.id],
      );
      const errors = await store.loadMessages(oldSession.id);

      expect(replacement.provider).toBe("codex");
      expect(replacement.status).toBe("idle");
      expect(oldState.rows[0]).toEqual({ status: "archived", compact_requested_at: null });
      expect(errors).toHaveLength(1);
      expect(errors[0]?.content).toMatchObject({
        type: "error",
        code: "context_compaction_expired",
        requestId,
        reason: "provider_changed",
        turnContinued: true,
      });
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [claimedTaskId]);
    }
  });

  test("updateProviderSessionId stores the SDK session id with model/core provenance and clears it together", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-1" });
    await store.updateProviderSessionId(created.id, "sdk-sess-123", "claude-fable-5-1", "thin");
    expect(await store.getById(created.id)).toMatchObject({
      provider_session_id: "sdk-sess-123",
      provider_options: {
        studio_provider_session_model: "claude-fable-5-1",
        [PROVIDER_SESSION_CORE_OPTION]: "thin",
      },
    });
    await store.updateProviderSessionId(created.id, null);
    expect(await store.getById(created.id)).toMatchObject({ provider_session_id: null, provider_options: {} });
  });

  test("updateRuntimeCapabilityPromptDigest preserves unrelated provider options", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-1" });
    await pool.query(`UPDATE agent_sessions SET provider_options = '{"unrelated":true}'::jsonb WHERE id = $1`, [
      created.id,
    ]);

    await store.updateRuntimeCapabilityPromptDigest(created.id, "digest-123");

    expect((await store.getById(created.id))?.provider_options).toEqual({
      unrelated: true,
      runtime_capability_prompt_digest: "digest-123",
    });
  });

  test("updateCliRunDiagnostics stores last CLI run under provider_options", async () => {
    const created = await store.getOrCreate({ taskId, provider: "codex", cwdPath: "/tmp/agent-1" });
    await pool.query(`UPDATE agent_sessions SET provider_options = '{"unrelated":true}'::jsonb WHERE id = $1`, [
      created.id,
    ]);

    await store.updateCliRunDiagnostics?.(created.id, {
      provider: "codex",
      runtime: "sandbox",
      exit_code: 1,
      stderr_bytes: 0,
      outcome: "fail",
      terminal_event: "process_exit",
      diagnostics: "",
    });

    expect((await store.getById(created.id))?.provider_options).toEqual({
      unrelated: true,
      cli_run_diagnostics: {
        provider: "codex",
        runtime: "sandbox",
        exit_code: 1,
        stderr_bytes: 0,
        outcome: "fail",
        terminal_event: "process_exit",
        diagnostics: "",
      },
    });
  });

  test("appendMessage persists + duplicate (session_id, seq) is a no-op", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-1" });
    const env = makeEnvelope(created.id, 1);
    await store.appendMessage(env);
    // Replay with a different id but same seq — should be a no-op (idempotent).
    await store.appendMessage({ ...env, id: randomUUID() });
    const r = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM agent_messages WHERE session_id = $1 AND seq = 1`,
      [created.id],
    );
    expect(Number(r.rows[0]?.count ?? 0)).toBe(1);
    const reloaded = await store.getById(created.id);
    expect(reloaded?.last_message_at).not.toBeNull();
  });

  test("blocks an authored user message behind the deletion fence and rejects it after disable commits", async () => {
    const fencedTaskId = await seedTask(pool);
    const creator = await pool.query<{ created_by: string }>("SELECT created_by FROM tasks WHERE id = $1", [
      fencedTaskId,
    ]);
    const userId = creator.rows[0]!.created_by;
    const session = await store.getOrCreate({
      taskId: fencedTaskId,
      provider: "claude",
      cwdPath: "/tmp/account-deletion-writer-fence",
    });
    const deletion = await pool.connect();
    let deletionCommitted = false;
    try {
      await deletion.query("BEGIN");
      await deletion.query("UPDATE users SET disabled = TRUE WHERE id = $1", [userId]);

      let appendSettled = false;
      const append = store
        .appendMessage(
          makeEnvelope(session.id, 1, {
            role: "user",
            content: {
              type: "message",
              role: "user",
              text: "late identity snapshot",
              author: {
                id: userId,
                email: `st-${userId}@test.local`,
                name: "st",
                avatarUrl: `/api/users/${userId}/avatar`,
              },
            },
          }),
        )
        .finally(() => {
          appendSettled = true;
        });

      await Bun.sleep(50);
      expect(appendSettled).toBe(false);
      await deletion.query("COMMIT");
      deletionCommitted = true;
      await expect(append).rejects.toMatchObject({ code: "ACCOUNT_DELETION_IN_PROGRESS", statusCode: 403 });
      expect(
        Number(
          (
            await pool.query<{ count: string }>(
              "SELECT COUNT(*)::text AS count FROM agent_messages WHERE session_id = $1",
              [session.id],
            )
          ).rows[0]?.count ?? "0",
        ),
      ).toBe(0);
    } finally {
      if (!deletionCommitted) await deletion.query("ROLLBACK").catch(() => {});
      deletion.release();
      await pool.query("DELETE FROM tasks WHERE id = $1", [fencedTaskId]);
    }
  });

  test("refuses an answer to an agent question from an account already being deleted", async () => {
    const fencedTaskId = await seedTask(pool);
    const creator = await pool.query<{ created_by: string }>("SELECT created_by FROM tasks WHERE id = $1", [
      fencedTaskId,
    ]);
    const userId = creator.rows[0]!.created_by;
    const session = await store.getOrCreate({ taskId: fencedTaskId, provider: "claude", cwdPath: "/tmp/answer-fence" });
    try {
      await pool.query("UPDATE users SET disabled = TRUE WHERE id = $1", [userId]);
      const answer = {
        ...makeEnvelope(session.id, 1, {
          role: "user",
          content: {
            type: "agent_answer",
            questionId: "q1",
            text: "Blue",
            author: { id: userId, email: `st-${userId}@test.local`, name: "st" },
          } as never,
        }),
        message_type: "agent_answer" as const,
      };

      await expect(store.appendMessageIfAbsent?.(answer)).rejects.toMatchObject({
        code: "ACCOUNT_DELETION_IN_PROGRESS",
      });
    } finally {
      await pool.query("UPDATE users SET disabled = FALSE WHERE id = $1", [userId]);
      await pool.query("DELETE FROM tasks WHERE id = $1", [fencedTaskId]);
    }
  });

  test("appendMessageIfAbsent reports the one durable owner and preserves the original row", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-insert-owner" });
    const original = makeEnvelope(created.id, 1);
    const concurrent = await Promise.all([
      store.appendMessageIfAbsent?.(original),
      store.appendMessageIfAbsent?.(original),
    ]);
    expect(concurrent.sort()).toEqual(["exact_existing", "inserted"]);
    expect(await store.appendMessageIfAbsent?.(original)).toBe("exact_existing");
    expect(await store.appendMessageIfAbsent?.({ ...original, id: randomUUID() })).toBe("conflict");

    const persisted = await pool.query<{ id: string }>(
      `SELECT id FROM agent_messages WHERE session_id = $1 AND seq = 1`,
      [created.id],
    );
    expect(persisted.rows).toEqual([{ id: original.id }]);
  });

  test("appendTerminalMessages allocates the tail once and is idempotent on turn identity", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-terminal-tail" });
    await store.appendMessage(makeEnvelope(created.id, 7));
    const input = {
      idempotencyKey: "synthetic-error",
      session_id: created.id,
      role: "system" as const,
      message_type: "error" as const,
      content: { type: "error" as const, message: "The turn failed.", recoverable: true },
      parent_id: null,
      subagent_id: null,
      created_at: new Date("2030-01-02T00:00:00.000Z"),
    };

    const first = await store.appendTerminalMessages?.("turn-a", [input]);
    const replay = await store.appendTerminalMessages?.("turn-a", [{ ...input, created_at: new Date() }]);
    await expect(
      store.appendTerminalMessages?.("turn-a", [
        {
          ...input,
          content: { type: "error", message: "A different failure.", recoverable: true },
        },
      ]),
    ).rejects.toThrow("was reused with different content");

    expect(first?.[0]).toMatchObject({ inserted: true, envelope: { seq: 8 } });
    expect(replay?.[0]).toMatchObject({ inserted: false, envelope: { seq: 8 } });
    expect(await store.latestSeq(created.id)).toBe(8);
    expect((await store.loadMessages(created.id)).at(-1)?.content).toEqual(input.content);
  });

  test("appendTerminalMessages serializes concurrent terminal groups without sequence loss", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-terminal-race" });
    const input = (key: string) => ({
      idempotencyKey: key,
      session_id: created.id,
      role: "system" as const,
      message_type: "error" as const,
      content: { type: "error" as const, message: key, recoverable: true },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    });

    const [a, b] = await Promise.all([
      store.appendTerminalMessages?.("turn-a", [input("error-a")]),
      store.appendTerminalMessages?.("turn-b", [input("error-b")]),
    ]);

    expect([a?.[0]?.envelope.seq, b?.[0]?.envelope.seq].sort()).toEqual([1, 2]);
    expect(await store.loadMessages(created.id)).toHaveLength(2);
  });

  test("settleTerminalBundle rolls back transcript rows when the terminal status write fails", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-terminal-rollback" });
    await store.setStatus(created.id, "running");
    const failingStore = createAgentSessionStore(
      failOnceOnTransactionQuery(pool, (sql) => sql.includes("WITH sess AS") && sql.includes("UPDATE agent_sessions")),
    );
    const message = {
      idempotencyKey: "terminal-lifecycle:error",
      session_id: created.id,
      role: "system" as const,
      message_type: "lifecycle" as const,
      content: { type: "lifecycle" as const, status: "error" as const },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    };

    await expect(
      failingStore.settleTerminalBundle?.({
        sessionId: created.id,
        taskId,
        turnId: "turn-rollback",
        status: "error",
        messages: [message],
      }),
    ).rejects.toThrow("Failed to settle terminal bundle");
    expect((await store.getById(created.id))?.status).toBe("running");
    expect((await store.loadMessages(created.id)).some((envelope) => envelope.content.type === "lifecycle")).toBe(
      false,
    );
  });

  test.each([
    "inprocess",
    "resumed",
    "stale",
  ] as const)("question answer %s keeps its ordinary user turn ownership", async (mode) => {
    const taskId = await seedTask(pool);
    try {
      const originalId = randomUUID();
      const claim = await claimAgentSessionForTurn(pool, {
        taskId,
        provider: "claude",
        cwdPath: `/tmp/question-terminal-${mode}`,
        turnId: originalId,
      });
      const sessionId = claim.session.id;
      const user = makeEnvelope(sessionId, 1, {
        id: originalId,
        role: "user",
        content: { type: "message", role: "user", text: "build my page" },
      });
      await store.appendMessage(user);
      const questionId = randomUUID();
      const question = makeEnvelope(sessionId, 2, {
        role: "assistant",
        message_type: "agent_question",
        content: {
          type: "agent_question",
          questionId,
          header: "Details",
          question: "Which color?",
          options: [],
          multiSelect: false,
          allowFreeText: true,
          status: "pending",
        },
      });
      await store.appendMessage(question);
      // An answer to an old question may arrive after a newer ordinary prompt.
      // Its owner comes from the question, never whichever user row precedes the answer.
      if (mode === "stale") {
        await store.setStatus(sessionId, "idle");
        const newerId = randomUUID();
        await claimAgentSessionForTurn(pool, {
          taskId,
          provider: "claude",
          cwdPath: claim.session.cwd_path,
          turnId: newerId,
        });
        await store.appendMessage(
          makeEnvelope(sessionId, 3, {
            id: newerId,
            role: "user",
            content: { type: "message", role: "user", text: "start a different page" },
          }),
        );
      }
      const answer = makeEnvelope(sessionId, mode === "stale" ? 4 : 3, {
        role: "user",
        message_type: "agent_answer",
        content: { type: "agent_answer", questionId, selectedOptionIds: [], selectedOptions: [], text: "Blue" },
      });
      await store.appendMessage(answer);
      await pool.query(
        `INSERT INTO pending_agent_questions
      (id, session_id, task_id, header, question, status, asked_message_id, answered_message_id)
      VALUES ($1, $2, $3, 'Details', 'Which color?', 'answered', $4, $5)`,
        [questionId, sessionId, taskId, question.id, answer.id],
      );
      await store.setStatus(sessionId, "running");
      const input = {
        sessionId,
        taskId,
        turnId: mode === "inprocess" ? originalId : answer.id,
        status: "idle" as const,
        turnOutcome: { failed: false },
        messages: [
          {
            idempotencyKey: "question-resume-lifecycle",
            session_id: sessionId,
            role: "system" as const,
            message_type: "lifecycle" as const,
            content: { type: "lifecycle" as const, status: "idle" as const },
            parent_id: answer.id,
            subagent_id: null,
            created_at: new Date(),
          },
        ],
      };
      const receipt = await store.settleTerminalBundle?.(input);
      expect(receipt).toMatchObject({ durable: true, ownsTerminalSettlement: mode !== "stale" });
      expect(await store.getById(sessionId)).toMatchObject({
        status: mode === "stale" ? "running" : "idle",
        turn_count: mode === "stale" ? 0 : 1,
      });
      const replay = await store.settleTerminalBundle?.(input);
      expect(replay).toMatchObject({ durable: true, ownsTerminalSettlement: false });
      expect((await store.loadMessages(sessionId)).filter((row) => row.message_type === "lifecycle")).toHaveLength(
        mode === "stale" ? 0 : 1,
      );
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    }
  });

  test("terminal replay preserves enriched lifecycle timing and normalizes a missing parent", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/terminal-enrichment" });
    const message = {
      idempotencyKey: "terminal-lifecycle",
      session_id: created.id,
      role: "system" as const,
      message_type: "lifecycle" as const,
      content: { type: "lifecycle" as const, status: "idle" as const },
      parent_id: randomUUID(),
      subagent_id: null,
      created_at: new Date(),
    };
    const first = await store.appendTerminalMessages!("enriched-turn", [message]);
    await store.updateLifecycleTiming(created.id, first[0]!.envelope.id, { finalize_ms: 12 });
    const replay = await store.appendTerminalMessages!("enriched-turn", [message]);
    expect(replay[0]).toMatchObject({
      inserted: false,
      envelope: { parent_id: null, content: { timing: { finalize_ms: 12 } } },
    });
    await expect(
      store.appendTerminalMessages!("enriched-turn", [
        {
          ...message,
          content: { type: "lifecycle", status: "error" },
        },
      ]),
    ).rejects.toThrow("was reused with different content");
  });

  test("worker settlement after eager Stop keeps terminal evidence and counts the attempt once", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/terminal-after-stop" });
    await store.setStatus(created.id, "running");
    const user = makeEnvelope(created.id, 1, {
      role: "user",
      content: { type: "message", role: "user", text: "stop this turn" },
    });
    await store.appendMessage(user);
    const stop = makeEnvelope(created.id, 2, {
      role: "system",
      message_type: "lifecycle",
      content: { type: "lifecycle", status: "interrupted" },
    });
    expect(
      (
        await finalizeSessionAndTaskWithMessage(pool, {
          sessionId: created.id,
          taskId,
          status: "interrupted",
          lifecycle: stop,
          onlyIfInFlight: true,
        })
      ).flipped,
    ).toBe(true);
    const input = {
      sessionId: created.id,
      taskId,
      turnId: user.id,
      status: "interrupted" as const,
      turnOutcome: { failed: false },
      messages: [
        {
          idempotencyKey: "worker-final-lifecycle",
          session_id: created.id,
          role: "system" as const,
          message_type: "lifecycle" as const,
          content: { type: "lifecycle" as const, status: "interrupted" as const, timing: { finalize_ms: 7 } },
          parent_id: user.id,
          subagent_id: null,
          created_at: new Date(),
        },
      ],
    };
    const first = await store.settleTerminalBundle!(input);
    const replay = await store.settleTerminalBundle!(input);
    expect(first).toMatchObject({ durable: true, ownsTerminalSettlement: true, turnOutcomeRecorded: true });
    expect(replay).toMatchObject({ durable: true, ownsTerminalSettlement: false, turnOutcomeRecorded: false });
    expect(await store.loadMessages(created.id)).toHaveLength(3);
    expect(await store.getById(created.id)).toMatchObject({ status: "interrupted", turn_count: 1 });
    expect((await pool.query(`SELECT status FROM tasks WHERE id = $1`, [taskId])).rows[0]).toEqual({
      status: "review",
    });
  });

  test("a claim-fenced settlement writes nothing once its claim was re-claimed or already settled", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/terminal-claim-fence" });
    const user = makeEnvelope(created.id, 1, {
      role: "user",
      content: { type: "message", role: "user", text: "fenced turn" },
    });
    await store.appendMessage(user);
    const setClaim = async (status: string, nonce: string) =>
      pool.query(
        `UPDATE agent_sessions
            SET status = $2,
                provider_options = jsonb_build_object($3::text, $4::text, 'studio_turn_claim_message_id', $5::text)
          WHERE id = $1`,
        [created.id, status, AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION, nonce, user.id],
      );
    const settle = () =>
      store.settleTerminalBundle!({
        sessionId: created.id,
        taskId,
        turnId: user.id,
        status: "interrupted",
        claimFence: { statuses: ["queued", "running", "awaiting_user"], claimNonce: "picked-up-claim" },
        messages: [
          {
            idempotencyKey: "lost-start-lifecycle",
            session_id: created.id,
            role: "system",
            message_type: "lifecycle",
            content: { type: "lifecycle", status: "interrupted" },
            parent_id: user.id,
            subagent_id: null,
            created_at: new Date(),
          },
        ],
      });

    // A new message re-claimed the session: its turn keeps its status and gets no row from us.
    await setClaim("queued", "newer-claim");
    expect(await settle()).toMatchObject({ durable: true, ownsTerminalSettlement: false });
    expect(await store.getById(created.id)).toMatchObject({ status: "queued" });
    // A Stop already settled the turn this worker picked up: no second terminal row.
    await setClaim("interrupted", "picked-up-claim");
    expect(await settle()).toMatchObject({ durable: true, ownsTerminalSettlement: false });
    expect(await store.loadMessages(created.id)).toHaveLength(1);
    // Still its own unsettled claim: the settlement owns it.
    await setClaim("queued", "picked-up-claim");
    expect(await settle()).toMatchObject({ durable: true, ownsTerminalSettlement: true });
    expect(await store.getById(created.id)).toMatchObject({ status: "interrupted" });
    expect(await store.loadMessages(created.id)).toHaveLength(2);
  });

  test("Stop and worker settlement use task-first locking without deadlocking", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/terminal-stop-race" });
    await store.setStatus(created.id, "running");
    const user = makeEnvelope(created.id, 1, {
      role: "user",
      content: { type: "message", role: "user", text: "stop race" },
    });
    await store.appendMessage(user);
    // Hold the same first lock as Stop; a session-first settlement would hold
    // the session while waiting here, then deadlock our session lock below.
    const stopper = await pool.connect();
    let settlement: ReturnType<NonNullable<typeof store.settleTerminalBundle>> | undefined;
    try {
      await stopper.query("BEGIN");
      await stopper.query("SET LOCAL lock_timeout = '2s'");
      await stopper.query(`SELECT id FROM tasks WHERE id = $1 FOR UPDATE`, [taskId]);
      let reachedTaskLock!: () => void;
      const taskLockReached = new Promise<void>((resolve) => {
        reachedTaskLock = resolve;
      });
      const observedPool = new Proxy(pool, {
        get(target, key, receiver) {
          if (key === "connect")
            return async () => {
              const client = await target.connect();
              return new Proxy(client, {
                get(owner, field, proxy) {
                  if (field === "query")
                    return (sql: string, params?: unknown[]) => {
                      if (sql.includes("FROM tasks WHERE id = $1 FOR UPDATE")) reachedTaskLock();
                      return owner.query(sql, params);
                    };
                  const value = Reflect.get(owner, field, proxy);
                  return typeof value === "function" ? value.bind(owner) : value;
                },
              });
            };
          const value = Reflect.get(target, key, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      settlement = createAgentSessionStore(observedPool).settleTerminalBundle!({
        sessionId: created.id,
        taskId,
        turnId: user.id,
        status: "interrupted",
        messages: [
          {
            idempotencyKey: "worker-interrupted",
            session_id: created.id,
            role: "system",
            message_type: "lifecycle",
            content: { type: "lifecycle", status: "interrupted" },
            parent_id: user.id,
            subagent_id: null,
            created_at: new Date(),
          },
        ],
      });
      await taskLockReached;
      await stopper.query(`SELECT id FROM agent_sessions WHERE id = $1 FOR UPDATE`, [created.id]);
      await stopper.query(`UPDATE agent_sessions SET status = 'interrupted' WHERE id = $1`, [created.id]);
      await stopper.query(`UPDATE tasks SET status = 'review' WHERE id = $1`, [taskId]);
      await stopper.query("COMMIT");
      expect(await settlement).toMatchObject({ durable: true, ownsTerminalSettlement: true });
    } finally {
      await stopper.query("ROLLBACK");
      stopper.release();
      await settlement?.catch(() => undefined);
    }
  });

  test("settleTerminalBundle archives an idle runaway session when the caller disables the in-flight guard", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-runaway-archive" });
    const claimFence = { statuses: ["idle"] as const, claimNonce: claimNonceFromOptions(created.provider_options) };
    const message = {
      idempotencyKey: "runaway-lifecycle",
      session_id: created.id,
      role: "system" as const,
      message_type: "lifecycle" as const,
      content: { type: "lifecycle" as const, status: "archived" as const },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    };

    const settle = (fence?: typeof claimFence) =>
      store.settleTerminalBundle?.({
        sessionId: created.id,
        taskId,
        turnId: "runaway-root-message-id",
        status: "archived",
        onlyIfInFlight: false,
        ...(fence ? { claimFence: fence } : {}),
        messages: [message],
      });
    // Skipping the in-flight and turn-ownership checks is only allowed fenced on the observed claim.
    await expect(settle()).rejects.toThrow("fenced on the claim it observed");
    const receipt = await settle(claimFence);

    expect(receipt).toMatchObject({ durable: true, ownsTerminalSettlement: true });
    expect((await store.getById(created.id))?.status).toBe("archived");
    expect(await store.loadMessages(created.id)).toHaveLength(1);
  });

  test("settleTerminalBundle leaves the chat's Recents activity caught up with its session", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/settle-activity" });
    await store.setStatus(created.id, "running");
    const user = makeEnvelope(created.id, 1, {
      role: "user",
      content: { type: "message", role: "user", text: "settle activity" },
    });
    await store.appendMessage(user);
    // A session write skipped behind someone else's chat-row lock (migration 322).
    await pool.query(`UPDATE tasks SET last_activity_at = '2020-01-01T00:00:00Z' WHERE id = $1`, [taskId]);

    const receipt = await store.settleTerminalBundle?.({
      sessionId: created.id,
      taskId,
      turnId: user.id,
      status: "idle",
      messages: [
        {
          idempotencyKey: "settle-activity",
          session_id: created.id,
          role: "system",
          message_type: "lifecycle",
          content: { type: "lifecycle", status: "idle" },
          parent_id: user.id,
          subagent_id: null,
          created_at: new Date(),
        },
      ],
    });
    expect(receipt).toMatchObject({ durable: true });

    const row = (
      await pool.query<{ stored: Date; live: Date }>(
        `SELECT t.last_activity_at AS stored,
                date_trunc('milliseconds', GREATEST(s.updated_at, s.last_message_at)) AS live
           FROM tasks t JOIN agent_sessions s ON s.task_id = t.id
          WHERE s.id = $1`,
        [created.id],
      )
    ).rows[0]!;
    expect(row.stored.getTime()).toBe(row.live.getTime());
  });

  test("settleTerminalBundle treats a different terminal owner as durable without adding foreign rows", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-terminal-loser" });
    await store.setStatus(created.id, "running");
    const winner = {
      idempotencyKey: "terminal-lifecycle:error",
      session_id: created.id,
      role: "system" as const,
      message_type: "lifecycle" as const,
      content: { type: "lifecycle" as const, status: "error" as const },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    };
    await store.settleTerminalBundle?.({
      sessionId: created.id,
      taskId,
      turnId: "winning-turn",
      status: "error",
      messages: [winner],
    });

    const loser = await store.settleTerminalBundle?.({
      sessionId: created.id,
      taskId,
      turnId: "losing-turn",
      status: "error",
      messages: [
        {
          ...winner,
          idempotencyKey: "terminal-lifecycle:interrupted",
          content: { type: "lifecycle" as const, status: "interrupted" as const },
        },
      ],
    });

    expect(loser).toMatchObject({ durable: true, ownsTerminalSettlement: false, messages: [] });
    expect((await store.getById(created.id))?.status).toBe("error");
    expect(await store.loadMessages(created.id)).toHaveLength(1);
  });

  test("settleTerminalBundle rejects a delayed older turn while the session is locked", async () => {
    const claimed = await claimAgentSessionForTurn(pool, {
      turnId: randomUUID(),
      taskId,
      provider: "claude",
      cwdPath: "/tmp/agent-terminal-successor",
    });
    const sessionId = claimed.session.id;
    await store.setStatus(sessionId, "running");
    const turnA = makeEnvelope(sessionId, 1, {
      role: "user",
      content: { type: "message", role: "user", text: "first turn" },
    });
    const turnB = makeEnvelope(sessionId, 2, {
      role: "user",
      content: { type: "message", role: "user", text: "successor turn" },
    });
    await store.appendMessage(turnA);
    await store.appendMessage(turnB);

    const receipt = await store.settleTerminalBundle?.({
      sessionId,
      taskId,
      turnId: turnA.id,
      status: "error",
      messages: [
        {
          idempotencyKey: "stale-terminal-error",
          session_id: sessionId,
          role: "system" as const,
          message_type: "error" as const,
          content: { type: "error" as const, message: "stale failure", recoverable: true },
          parent_id: null,
          subagent_id: null,
          created_at: new Date(),
        },
      ],
    });

    expect(receipt).toMatchObject({ durable: true, ownsTerminalSettlement: false, messages: [] });
    expect((await store.getById(sessionId))?.status).toBe("running");
    const task = await pool.query<{ status: string }>(`SELECT status FROM tasks WHERE id = $1`, [taskId]);
    expect(task.rows[0]?.status).toBe("running");
    const persisted = await store.loadMessages(sessionId);
    expect(persisted.map((message) => message.id)).toEqual([turnA.id, turnB.id]);
    expect(persisted.filter((message) => message.role === "system")).toHaveLength(0);
  });

  test("settleTerminalBundle redelivery converges to one bundle and exact replay cannot settle a successor turn", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-terminal-replay" });
    await store.setStatus(created.id, "running");
    const originalTurn = makeEnvelope(created.id, 1, {
      role: "user",
      content: { type: "message", role: "user", text: "original turn" },
    });
    await store.appendMessage(originalTurn);
    const messages = [
      {
        idempotencyKey: "terminal-error",
        session_id: created.id,
        role: "system" as const,
        message_type: "error" as const,
        content: { type: "error" as const, message: "The turn failed.", recoverable: true },
        parent_id: null,
        subagent_id: null,
        created_at: new Date(),
      },
      {
        idempotencyKey: "terminal-lifecycle:error",
        session_id: created.id,
        role: "system" as const,
        message_type: "lifecycle" as const,
        content: { type: "lifecycle" as const, status: "error" as const },
        parent_id: null,
        subagent_id: null,
        created_at: new Date(),
      },
    ];
    const first = await store.settleTerminalBundle?.({
      sessionId: created.id,
      taskId,
      turnId: originalTurn.id,
      status: "error",
      messages,
    });
    const sameTurnReplay = await store.settleTerminalBundle?.({
      sessionId: created.id,
      taskId,
      turnId: originalTurn.id,
      status: "error",
      messages: messages.map((message) => ({ ...message, created_at: new Date() })),
    });
    const successorTurn = makeEnvelope(created.id, 4, {
      role: "user",
      content: { type: "message", role: "user", text: "successor turn" },
    });
    await store.appendMessage(successorTurn);
    await store.setStatus(created.id, "running");
    await pool.query(`UPDATE tasks SET status = 'running' WHERE id = $1`, [taskId]);
    const before = await pool.query<{ push_terminal_transition_seq: string }>(
      `SELECT push_terminal_transition_seq::text FROM agent_sessions WHERE id = $1`,
      [created.id],
    );
    const replay = await store.settleTerminalBundle?.({
      sessionId: created.id,
      taskId,
      turnId: originalTurn.id,
      status: "error",
      messages: messages.map((message) => ({ ...message, created_at: new Date() })),
    });
    const after = await pool.query<{ push_terminal_transition_seq: string }>(
      `SELECT push_terminal_transition_seq::text FROM agent_sessions WHERE id = $1`,
      [created.id],
    );

    expect(first).toMatchObject({ durable: true, ownsTerminalSettlement: true });
    expect(sameTurnReplay).toMatchObject({ durable: true, ownsTerminalSettlement: false });
    expect(sameTurnReplay?.messages).toHaveLength(2);
    expect(replay).toMatchObject({ durable: true, ownsTerminalSettlement: false, messages: [] });
    expect((await store.getById(created.id))?.status).toBe("running");
    expect(
      (await pool.query<{ status: string }>(`SELECT status FROM tasks WHERE id = $1`, [taskId])).rows[0]?.status,
    ).toBe("running");
    expect(after.rows[0]).toEqual(before.rows[0]);
    expect((await store.loadMessages(created.id)).filter((message) => message.role === "system")).toHaveLength(2);
  });

  test("appendMessage debounces last_message_at without delaying message inserts", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-debounce" });
    await pool.query(`DELETE FROM agent_messages WHERE session_id = $1`, [created.id]);
    await pool.query(`UPDATE agent_sessions SET last_message_at = NULL WHERE id = $1`, [created.id]);
    const firstCreatedAt = new Date("2030-01-01T00:00:00.000Z");
    const withinDebounce = new Date(firstCreatedAt.getTime() + LAST_MESSAGE_AT_DEBOUNCE_MS - 1);
    const afterDebounce = new Date(firstCreatedAt.getTime() + LAST_MESSAGE_AT_DEBOUNCE_MS);

    await store.appendMessage(makeEnvelope(created.id, 1, { created_at: firstCreatedAt }));
    await store.appendMessage(makeEnvelope(created.id, 2, { created_at: withinDebounce }));
    const debounced = await store.getById(created.id);
    expect(debounced?.last_message_at?.getTime()).toBe(firstCreatedAt.getTime());
    expect(await store.loadMessages(created.id)).toHaveLength(2);

    await store.appendMessage(makeEnvelope(created.id, 3, { created_at: afterDebounce }));
    const refreshed = await store.getById(created.id);
    expect(refreshed?.last_message_at?.getTime()).toBe(afterDebounce.getTime());
    expect(await store.loadMessages(created.id)).toHaveLength(3);
  });

  test("updates timing on only the addressed lifecycle row", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-1" });
    await pool.query(`DELETE FROM agent_messages WHERE session_id = $1`, [created.id]);
    const lifecycle = makeEnvelope(created.id, 1, {
      role: "system",
      message_type: "lifecycle",
      content: { type: "lifecycle", status: "idle" },
    });
    const message = makeEnvelope(created.id, 2);
    await store.appendMessage(lifecycle);
    await store.appendMessage(message);

    expect(await store.updateLifecycleTiming(created.id, lifecycle.id, { queue_wait_ms: 12, sync_ms: 34 })).toBe(true);
    expect(await store.updateLifecycleTiming(created.id, message.id, { queue_wait_ms: 99 })).toBe(false);
    expect(await store.updateLifecycleTiming(randomUUID(), lifecycle.id, { queue_wait_ms: 99 })).toBe(false);

    const replayed = await store.loadMessages(created.id);
    expect(replayed[0]?.content).toMatchObject({
      type: "lifecycle",
      status: "idle",
      timing: { queue_wait_ms: 12, sync_ms: 34 },
    });
    expect(replayed[1]?.content).toEqual(message.content);
  });

  test("appendMessage persists with a null parent link when parent_id is orphaned (prod incident 2026-05-27)", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-1" });
    await pool.query(`DELETE FROM agent_messages WHERE session_id = $1`, [created.id]);
    // A child whose parent was lost to an earlier transient blip: parent_id
    // points at a row that does not exist. The FK violation must NOT fail the
    // turn — appendMessage falls back to a null parent link so the message
    // still persists (the FK is ON DELETE SET NULL; null is valid).
    const orphanedParent = randomUUID();
    const child = makeEnvelope(created.id, 1, { parent_id: orphanedParent });
    await store.appendMessage(child);
    const r = await pool.query<{ parent_id: string | null }>(
      `SELECT parent_id FROM agent_messages WHERE session_id = $1 AND seq = 1`,
      [created.id],
    );
    expect(r.rows.length).toBe(1);
    expect(r.rows[0]?.parent_id).toBeNull();
  });

  test("recordTurnOutcome bumps turn_count and tracks the failure streak (reset on success)", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-1" });
    expect(created.failure_count).toBe(0);
    expect(created.turn_count).toBe(0);

    const f1 = await store.recordTurnOutcome(created.id, { failed: true });
    expect(f1).toEqual({ failureCount: 1, turnCount: 1 });
    const f2 = await store.recordTurnOutcome(created.id, { failed: true });
    expect(f2).toEqual({ failureCount: 2, turnCount: 2 });

    // A success resets the failure streak but still counts the turn.
    const ok = await store.recordTurnOutcome(created.id, { failed: false });
    expect(ok).toEqual({ failureCount: 0, turnCount: 3 });

    const reloaded = await store.getById(created.id);
    expect(reloaded?.failure_count).toBe(0);
    expect(reloaded?.turn_count).toBe(3);
  });

  test("loadMessages honours afterSeq watermark + ordering", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-1" });
    // Clear any prior fixtures from this session for a deterministic slice.
    await pool.query(`DELETE FROM agent_messages WHERE session_id = $1`, [created.id]);
    for (const seq of [3, 1, 2]) {
      await store.appendMessage(makeEnvelope(created.id, seq));
    }
    const all = await store.loadMessages(created.id);
    expect(all.map((e) => e.seq)).toEqual([1, 2, 3]);

    const after1 = await store.loadMessages(created.id, 1);
    expect(after1.map((e) => e.seq)).toEqual([2, 3]);

    const afterAllSeq = await store.loadMessages(created.id, 99);
    expect(afterAllSeq).toEqual([]);
  });

  test("loadMessage returns only the exact message owned by the supplied session", async () => {
    const first = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-1" });
    const otherTaskId = await seedTask(pool);
    const second = await store.getOrCreate({ taskId: otherTaskId, provider: "claude", cwdPath: "/tmp/agent-2" });
    const message = makeEnvelope(first.id, 41);
    await store.appendMessage(message);
    const loadMessage = store.loadMessage;
    if (!loadMessage) throw new Error("session store must expose targeted message lookup");

    expect(await loadMessage(first.id, message.id)).toMatchObject({ id: message.id, session_id: first.id });
    expect(await loadMessage(second.id, message.id)).toBeNull();
    expect(await loadMessage(first.id, randomUUID())).toBeNull();
  });

  test("loadMessages elides inline base64 screenshots from already-persisted tool_result rows", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-1" });
    await pool.query(`DELETE FROM agent_messages WHERE session_id = $1`, [created.id]);
    const bigBase64 = "A".repeat(20_000);
    // Simulate a row written BEFORE the elision fix landed (base64 stored verbatim).
    await store.appendMessage(
      makeEnvelope(created.id, 1, {
        role: "tool",
        message_type: "tool_result",
        content: {
          type: "tool_result",
          toolUseId: "tu_1",
          output: [{ type: "image", data: bigBase64, mimeType: "image/jpeg" }],
          isError: false,
        },
      }),
    );

    const [replayed] = await store.loadMessages(created.id);
    expect(replayed?.content.type).toBe("tool_result");
    // Replay must not ship the base64 blob — it is replaced by a compact placeholder.
    expect(JSON.stringify(replayed)).not.toContain(bigBase64);
    const output = (replayed?.content as { output: Array<Record<string, unknown>> }).output;
    expect(output[0]).toEqual({
      type: "image",
      elided: true,
      mimeType: "image/jpeg",
      bytes: Math.floor((bigBase64.length * 3) / 4),
    });
  });

  test("appendMessage strips a NUL byte so a binary/PDF tool_result can't crash the turn (prod 2026-06-01)", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-nul" });
    await pool.query(`DELETE FROM agent_messages WHERE session_id = $1`, [created.id]);
    const NUL = String.fromCharCode(0);
    // A file/PDF Read tool returns raw bytes containing a NUL. Before the fix the
    // ::jsonb INSERT failed (Postgres: unsupported Unicode escape sequence), threw
    // DatabaseError, and killed the turn mid-stream. The append must now succeed.
    const env = makeEnvelope(created.id, 1, {
      role: "tool",
      message_type: "tool_result",
      content: {
        type: "tool_result",
        toolUseId: "tu_nul",
        output: `BT /F6 13.79 Tf (${NUL}garbage${NUL})`,
        isError: false,
      },
    });
    await store.appendMessage(env); // must NOT throw a DatabaseError
    const [replayed] = await store.loadMessages(created.id);
    const output = (replayed?.content as { output: string }).output;
    expect(output).not.toContain(NUL); // NUL stripped at the persist boundary
    expect(output).toContain("garbage"); // surrounding text preserved
  });

  test("latestSeq returns 0 for empty session, max(seq) otherwise", async () => {
    const created = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/agent-1" });
    await pool.query(`DELETE FROM agent_messages WHERE session_id = $1`, [created.id]);
    expect(await store.latestSeq(created.id)).toBe(0);
    await store.appendMessage(makeEnvelope(created.id, 1));
    await store.appendMessage(makeEnvelope(created.id, 5));
    expect(await store.latestSeq(created.id)).toBe(5);
  });

  test("reset clears a pending compaction token in the transcript transaction", async () => {
    const resetTaskId = await seedTask(pool);
    const requestId = "2026-07-27T15:16:17.123456Z";
    try {
      const session = await store.getOrCreate({
        taskId: resetTaskId,
        provider: "claude",
        cwdPath: "/tmp/reset-pending-compaction",
      });
      const first = makeEnvelope(session.id, 1);
      await store.appendMessage(first);
      await store.appendMessage(makeEnvelope(session.id, 2));
      await pool.query(
        `UPDATE agent_sessions
            SET status = 'error',
                provider_session_id = 'reset-provider-thread',
                compact_requested_at = $2::timestamptz
          WHERE id = $1`,
        [session.id, requestId],
      );
      const failingPool = new Proxy(pool, {
        get(target, property, receiver) {
          if (property === "connect") {
            return async () => {
              const client = await target.connect();
              return new Proxy(client, {
                get(clientTarget, clientProperty, clientReceiver) {
                  if (clientProperty === "query") {
                    return async (sql: string, params?: unknown[]) => {
                      if (sql.includes("UPDATE agent_sessions") && sql.includes("last_message_at")) {
                        throw new Error("injected reset failure");
                      }
                      return clientTarget.query(sql, params);
                    };
                  }
                  const value = Reflect.get(clientTarget, clientProperty, clientReceiver) as unknown;
                  return typeof value === "function" ? value.bind(clientTarget) : value;
                },
              });
            };
          }
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as PgPool;

      await expect(resetAgentSessionToMessage(failingPool, session.id, first.id)).rejects.toThrow(
        "Failed to reset agent_session",
      );
      expect(await store.loadMessages(session.id)).toHaveLength(2);
      const afterRollback = await pool.query<{
        provider_session_id: string | null;
        compact_requested_at: Date | null;
      }>(`SELECT provider_session_id, compact_requested_at FROM agent_sessions WHERE id = $1`, [session.id]);
      expect(afterRollback.rows[0]).toEqual({
        provider_session_id: "reset-provider-thread",
        compact_requested_at: new Date(requestId),
      });

      const messages = await resetAgentSessionToMessage(pool, session.id, first.id);
      expect(messages.map((message) => message.id)).toEqual([first.id]);
      const reset = await pool.query<{
        status: string;
        provider_session_id: string | null;
        compact_requested_at: Date | null;
      }>(`SELECT status, provider_session_id, compact_requested_at FROM agent_sessions WHERE id = $1`, [session.id]);
      expect(reset.rows[0]).toEqual({
        status: "idle",
        provider_session_id: null,
        compact_requested_at: null,
      });
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [resetTaskId]);
    }
  });

  test("finalizeWithTaskAndMessage stops the turn but leaves a column a person chose", async () => {
    // Its own task, so the column it leaves does not leak into the sequence tests above.
    const ownTaskId = await seedTask(pool);
    const created = await store.getOrCreate({ taskId: ownTaskId, provider: "claude", cwdPath: "/tmp/agent-2" });
    await store.setStatus(created.id, "running");
    await pool.query(`UPDATE tasks SET status = 'review' WHERE id = $1`, [ownTaskId]);
    const lifecycle: AgentEventEnvelope = {
      id: randomUUID(),
      session_id: created.id,
      seq: 0,
      role: "system",
      message_type: "lifecycle",
      content: { type: "lifecycle", status: "interrupted" },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    };
    const result = await store.finalizeWithTaskAndMessage?.(created.id, ownTaskId, "interrupted", lifecycle, {
      expectedStatus: "running",
    });
    expect(result?.flipped).toBe(true);
    const row = await pool.query<{ status: string; task_status: string }>(
      `SELECT s.status, t.status AS task_status FROM agent_sessions s JOIN tasks t ON t.id = s.task_id WHERE s.id = $1`,
      [created.id],
    );
    expect(row.rows[0]).toEqual({ status: "interrupted", task_status: "review" });
  });
});
