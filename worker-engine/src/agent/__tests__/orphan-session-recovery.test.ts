/**
 * Tests for orphan-session-recovery — the startup sweep that catches
 * agent_sessions stuck in 'running' because a deploy / SIGKILL killed
 * the SDK subprocess mid-turn.
 */

import { describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import type { PgPool } from "@/db/pool.ts";
import { createCrashTerminalTransitionHandler } from "@/queue/agent-crash-terminal-transition.ts";
import { AGENT_TURN_JOB_TYPE } from "@/queue/agent-worker.ts";
import {
  createOrphanSessionRecoveryDaemon,
  QUEUED_ORPHAN_MIN_IDLE_MS,
  recoverOrphanedAgentSessions,
} from "../orphan-session-recovery.ts";

interface FakeQuery {
  match: (sql: string) => boolean;
  rows: unknown[];
}

interface FakeQueryCall {
  sql: string;
  params: unknown[];
}

interface FakeInsertedMessage {
  seq: number;
  messageType: string;
  content: string;
}

/**
 * Orphan settlement runs in one transaction: it locks the session, allocates the terminal
 * rows at the transcript tail, and commits only when the push transition flipped. The fake
 * models that on one shared query handler; a `SELECT_MAX_SEQ` handler seeds the tail.
 */
function makePool(handlers: FakeQuery[]): {
  pool: PgPool;
  calls: FakeQueryCall[];
  inserted: FakeInsertedMessage[];
} {
  const calls: FakeQueryCall[] = [];
  const inserted: FakeInsertedMessage[] = [];
  const query = async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params: params ?? [] });
    if (INSERT_MESSAGE(sql)) {
      const tail = handlers.find((h) => h.match === SELECT_MAX_SEQ)?.rows[0] as { max: string | null } | undefined;
      const seq = Number(tail?.max ?? 0) + inserted.length + 1;
      inserted.push({ seq, messageType: String(params?.[3]), content: String(params?.[4]) });
      return {
        rows: [
          {
            id: params?.[0],
            session_id: params?.[1],
            seq,
            role: params?.[2],
            message_type: params?.[3],
            content: params?.[4],
            parent_id: null,
            subagent_id: params?.[6] ?? null,
            created_at: params?.[7],
          },
        ],
        rowCount: 1,
      };
    }
    for (const h of handlers) if (h.match(sql)) return { rows: h.rows, rowCount: h.rows.length };
    if (LOCK_SESSION(sql)) {
      return { rows: [{ id: params?.[0], status: "running", provider_options: {} }], rowCount: 1 };
    }
    if (SELECT_SESSION_TASK(sql)) {
      const sessionId = String(params?.[0]);
      return {
        rows: [{ task_id: sessionId === "sess-orphan" ? "task-123" : `task-${sessionId}`, turn_id: null }],
        rowCount: 1,
      };
    }
    if (FINALIZE_PUSH(sql)) {
      return {
        rows: [
          {
            task_id: String(params?.[1]),
            transition_seq: "1",
            settlement_activity_at: "2026-08-19T12:00:00.000Z",
          },
        ],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  };
  const pool = {
    query,
    connect: async () => ({ query, release: () => undefined }),
  } as unknown as PgPool;
  return { pool, calls, inserted };
}

function agentJob(sessionId: string): { run_id: string; payload: { kind: string } } {
  return { run_id: sessionId, payload: { kind: AGENT_TURN_JOB_TYPE } };
}

/**
 * Every fixture entry stands for a job the queue still owns (pending or
 * active), so the live-jobs read returns its payload. The Lua that does that
 * read is proven against a real Redis in `queue-live-job-payloads.integration`.
 */
function makeRedis(jobData: Record<string, object | string>): Redis {
  return {
    async eval(): Promise<string[]> {
      return Object.values(jobData).map((v) => (typeof v === "string" ? v : JSON.stringify(v)));
    },
  } as unknown as Redis;
}

const SELECT_RUNNING = (sql: string) =>
  sql.includes("SELECT id FROM agent_sessions") && sql.includes("status = 'running'");
const SELECT_QUEUED = (sql: string) =>
  sql.includes("SELECT id FROM agent_sessions") && sql.includes("status = 'queued'");
const RECOVER_COMPACTING = (sql: string) => sql.includes("WITH stale_claims") && sql.includes("compaction_claim_token");
const SELECT_MAX_SEQ = (sql: string) => sql.includes("MAX(seq)") && sql.includes("agent_messages");
const INSERT_MESSAGE = (sql: string) => sql.includes("INSERT INTO agent_messages");
const SELECT_SESSION_TASK = (sql: string) => sql.includes("SELECT sessions.task_id");
const LOCK_SESSION = (sql: string) =>
  sql.includes("SELECT id, status, provider_options FROM agent_sessions WHERE id = $1 FOR UPDATE");
const FINALIZE_PUSH = (sql: string) => sql.includes("push_terminal_transition_seq = push_terminal_transition_seq + 1");
const UPDATE_TASK = (sql: string) => FINALIZE_PUSH(sql) && sql.includes("UPDATE tasks");

describe("recoverOrphanedAgentSessions", () => {
  test("happy path: flips orphaned session to error + appends two envelopes", async () => {
    const { pool, calls, inserted } = makePool([
      { match: SELECT_RUNNING, rows: [{ id: "sess-orphan" }, { id: "sess-live" }] },
      { match: SELECT_MAX_SEQ, rows: [{ max: "42" }] },
    ]);
    const redis = makeRedis({ "queue:job:job-1": agentJob("sess-live") });

    const result = await recoverOrphanedAgentSessions({ pool, redis });

    expect(result.marked_error).toBe(1);
    expect(result.orphan_session_ids).toEqual(["sess-orphan"]);
    expect(result.live_in_redis).toBe(1);
    expect(result.running_total).toBe(2);

    expect(inserted.length).toBe(2);
    expect(inserted[0]?.seq).toBe(43); // seq = max + 1 (error envelope)
    expect(inserted[1]?.seq).toBe(44); // seq = max + 2 (lifecycle envelope)
    expect(inserted[0]?.messageType).toBe("error");
    expect(inserted[1]?.messageType).toBe("lifecycle");

    const errorContent = JSON.parse(inserted[0]?.content ?? "") as {
      type: string;
      message: string;
      recoverable: boolean;
    };
    expect(errorContent.type).toBe("error");
    expect(errorContent.recoverable).toBe(true);
    // The sweep sees only a running session with no queue entry. It never sees
    // a worker restart, so the copy must not claim one (production, 2026-11-05:
    // every provider run of the turn had succeeded and nothing had restarted).
    expect(errorContent.message).toBe(
      "This turn stopped without finishing and could not be picked up again. Send your message again — the conversation context is preserved.",
    );
    expect(errorContent.message).not.toMatch(/restart/i);

    const lifecycleContent = JSON.parse(inserted[1]?.content ?? "") as { type: string; status: string };
    expect(lifecycleContent).toEqual({ type: "lifecycle", status: "error" });
    expect(calls.some((c) => c.sql === "COMMIT")).toBe(true);

    const updates = calls.filter((c) => FINALIZE_PUSH(c.sql));
    expect(updates.length).toBe(1);
    expect(updates[0]?.params[0]).toBe("sess-orphan");
  });

  test("mirrors the recovered session's task to `failed` (P1-6)", async () => {
    // The session UPDATE returns the owning task_id (RETURNING task_id),
    // so the recovery must follow up by flipping tasks.status to `failed`
    // — an orphaned session can't leave its task stuck `running`/`draft`.
    const { pool, calls } = makePool([
      { match: SELECT_RUNNING, rows: [{ id: "sess-orphan" }] },
      { match: SELECT_MAX_SEQ, rows: [{ max: "7" }] },
    ]);
    const redis = makeRedis({});

    await recoverOrphanedAgentSessions({ pool, redis });

    const taskUpdates = calls.filter((c) => UPDATE_TASK(c.sql));
    expect(taskUpdates.length).toBe(1);
    expect(taskUpdates[0]?.params.slice(0, 4)).toEqual(["sess-orphan", "task-123", "error", "failed"]);
  });

  test("does not touch the task when the session was already moved off `running`", async () => {
    // UPDATE ... WHERE status = 'running' returns no row → another path
    // owns the task status; the mirror must be skipped.
    const { pool, calls } = makePool([
      { match: SELECT_RUNNING, rows: [{ id: "sess-orphan" }] },
      { match: SELECT_MAX_SEQ, rows: [{ max: "7" }] },
      { match: FINALIZE_PUSH, rows: [] },
    ]);
    const redis = makeRedis({});

    await recoverOrphanedAgentSessions({ pool, redis });

    expect(calls.filter((c) => FINALIZE_PUSH(c.sql))).toHaveLength(1);
    // The tentative terminal rows roll back with the status write they belong to.
    expect(calls.some((c) => c.sql === "ROLLBACK")).toBe(true);
    expect(calls.some((c) => c.sql === "COMMIT")).toBe(false);
  });

  test("no orphans when every running session has a backing agent_turn job", async () => {
    const { pool, calls } = makePool([{ match: SELECT_RUNNING, rows: [{ id: "sess-a" }, { id: "sess-b" }] }]);
    const redis = makeRedis({
      "queue:job:job-a": agentJob("sess-a"),
      "queue:job:job-b": agentJob("sess-b"),
    });

    const result = await recoverOrphanedAgentSessions({ pool, redis });

    expect(result.marked_error).toBe(0);
    expect(result.orphan_session_ids).toEqual([]);
    expect(calls.some((c) => FINALIZE_PUSH(c.sql))).toBe(false);
    expect(calls.some((c) => INSERT_MESSAGE(c.sql))).toBe(false);
  });

  test("non-agent jobs (DAG runs) do not count as liveness for agent sessions", async () => {
    const { pool, inserted } = makePool([
      { match: SELECT_RUNNING, rows: [{ id: "sess-orphan" }] },
      { match: SELECT_MAX_SEQ, rows: [{ max: null }] },
    ]);
    // DAG run job carries the same key prefix + identical-looking run_id
    // but a different `payload.kind`. Must be ignored.
    const redis = makeRedis({
      "queue:job:job-dag": { run_id: "sess-orphan", payload: { kind: "step_run" } },
    });

    const result = await recoverOrphanedAgentSessions({ pool, redis });

    expect(result.marked_error).toBe(1);
    expect(result.live_in_redis).toBe(0);
    expect(inserted[0]?.seq).toBe(1); // empty history → seq starts at 1
  });

  test("malformed job-data does not crash; affected sessions are treated as orphaned", async () => {
    const { pool } = makePool([
      { match: SELECT_RUNNING, rows: [{ id: "sess-malformed" }] },
      { match: SELECT_MAX_SEQ, rows: [{ max: "0" }] },
    ]);
    const redis = makeRedis({ "queue:job:job-broken": "{not valid json" });

    const result = await recoverOrphanedAgentSessions({ pool, redis });

    expect(result.marked_error).toBe(1);
    expect(result.orphan_session_ids).toEqual(["sess-malformed"]);
    expect(result.live_in_redis).toBe(0);
  });

  test("recovers a queued session whose queue entry is gone", async () => {
    const { pool, calls, inserted } = makePool([
      { match: SELECT_RUNNING, rows: [] },
      { match: SELECT_QUEUED, rows: [{ id: "sess-queued-orphan" }] },
    ]);
    const redis = makeRedis({});

    const result = await recoverOrphanedAgentSessions({ pool, redis });

    expect(result.marked_error).toBe(1);
    expect(result.queued_orphans).toBe(1);
    expect(result.orphan_session_ids).toEqual(["sess-queued-orphan"]);
    // The turn never started, so the user is told that — not that a worker
    // died mid-answer.
    const errorInsert = inserted.find((message) => message.messageType === "error");
    expect(errorInsert?.content).toContain("never reached a worker");
    expect(calls.some((c) => UPDATE_TASK(c.sql))).toBe(true);
  });

  test("leaves a queued session alone while its queue entry still exists", async () => {
    const { pool, calls } = makePool([
      { match: SELECT_RUNNING, rows: [] },
      { match: SELECT_QUEUED, rows: [{ id: "sess-waiting" }] },
    ]);
    const redis = makeRedis({ "queue:job:job-1": agentJob("sess-waiting") });

    const result = await recoverOrphanedAgentSessions({ pool, redis });

    expect(result.marked_error).toBe(0);
    expect(result.queued_orphans).toBe(0);
    expect(calls.some((c) => FINALIZE_PUSH(c.sql))).toBe(false);
    expect(calls.some((c) => INSERT_MESSAGE(c.sql))).toBe(false);
  });

  test("never sweeps a queued session inside the admission grace window", async () => {
    const { pool, calls } = makePool([
      { match: SELECT_RUNNING, rows: [] },
      { match: SELECT_QUEUED, rows: [] },
    ]);
    const redis = makeRedis({});

    await recoverOrphanedAgentSessions({ pool, redis });

    // The boot sweep uses minIdleMs 0 for `running`, but the HTTP server is
    // already admitting messages, so `queued` must keep its own floor.
    const queuedQuery = calls.find((c) => SELECT_QUEUED(c.sql));
    expect(queuedQuery?.params[0]).toBe(QUEUED_ORPHAN_MIN_IDLE_MS);
    const runningQuery = calls.find((c) => SELECT_RUNNING(c.sql));
    expect(runningQuery?.params[0]).toBe(0);
  });

  test("a longer watchdog grace still wins over the queued floor", async () => {
    const { pool, calls } = makePool([
      { match: SELECT_RUNNING, rows: [] },
      { match: SELECT_QUEUED, rows: [] },
    ]);
    const redis = makeRedis({});

    await recoverOrphanedAgentSessions({ pool, redis }, { minIdleMs: 10 * 60 * 1000 });

    expect(calls.find((c) => SELECT_QUEUED(c.sql))?.params[0]).toBe(10 * 60 * 1000);
  });

  test("empty Redis + no running or queued sessions is a no-op", async () => {
    const { pool, calls } = makePool([{ match: SELECT_RUNNING, rows: [] }]);
    const redis = makeRedis({});

    const result = await recoverOrphanedAgentSessions({ pool, redis });

    expect(result).toEqual({
      marked_error: 0,
      running_total: 0,
      queued_total: 0,
      live_in_redis: 0,
      queued_orphans: 0,
      orphan_session_ids: [],
      compacting_recovered: 0,
      compacting_session_ids: [],
    });
    expect(calls.some((c) => FINALIZE_PUSH(c.sql))).toBe(false);
    expect(calls.some((c) => INSERT_MESSAGE(c.sql))).toBe(false);
  });

  test("stale compacting recovery returns to idle by token CAS without task/error side effects", async () => {
    const { pool, calls } = makePool([
      { match: RECOVER_COMPACTING, rows: [{ id: "sess-compact-stale" }] },
      { match: SELECT_RUNNING, rows: [] },
    ]);
    const entries: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const result = await recoverOrphanedAgentSessions({
      pool,
      redis: makeRedis({}),
      logger: {
        info: (message, fields) => entries.push({ message, fields }),
        error: (message, fields) => entries.push({ message, fields }),
      },
    });

    expect(result.compacting_recovered).toBe(1);
    expect(result.compacting_session_ids).toEqual(["sess-compact-stale"]);
    const recovery = calls.find((call) => RECOVER_COMPACTING(call.sql));
    expect(recovery?.sql).toContain("session.compaction_claim_token = stale_claims.compaction_claim_token");
    expect(recovery?.sql).toContain("session.updated_at = stale_claims.updated_at");
    expect(recovery?.sql.match(/updated_at < NOW\(\) - INTERVAL/g)).toHaveLength(2);
    expect(recovery?.sql).toContain("SET status = 'idle'");
    expect(calls.some((call) => INSERT_MESSAGE(call.sql))).toBe(false);
    expect(calls.some((call) => UPDATE_TASK(call.sql))).toBe(false);
    expect(calls.some((call) => FINALIZE_PUSH(call.sql))).toBe(false);
    const outcome = entries.find((entry) => entry.message === "context-compaction outcome");
    expect(outcome).toMatchObject({
      fields: {
        trigger: "recovery",
        outcome: "recovered",
        reason: "stale_claim",
        recovered: 1,
        sample_session_ids: ["sess-compact-stale"],
      },
    });
    expect(typeof outcome?.fields?.duration_ms).toBe("number");
    expect(outcome?.fields?.duration_ms).toBeGreaterThanOrEqual(0);
    expect(outcome?.fields).not.toHaveProperty("claim_token");
  });

  test("does not touch sessions in awaiting_user / interrupted / error / idle / archived", async () => {
    const { pool, calls } = makePool([{ match: SELECT_RUNNING, rows: [] }]);
    const redis = makeRedis({});

    await recoverOrphanedAgentSessions({ pool, redis });

    const select = calls.find((c) => SELECT_RUNNING(c.sql));
    // Status filter is hard-coded in the query string — assert literal
    // so a future relaxation doesn't silently sweep awaiting_user.
    expect(select?.sql).toContain("status = 'running'");
    expect(select?.sql).not.toContain("awaiting_user");
  });

  test("minIdleMs is passed to the SQL grace filter", async () => {
    const { pool, calls } = makePool([{ match: SELECT_RUNNING, rows: [] }]);
    const redis = makeRedis({});

    await recoverOrphanedAgentSessions({ pool, redis }, { minIdleMs: 300_000 });

    const select = calls.find((c) => SELECT_RUNNING(c.sql));
    expect(select?.sql).toContain("updated_at < NOW() - INTERVAL '1 millisecond' * $1");
    expect(select?.params[0]).toBe(300_000);
  });

  test("publishes envelopes via bus when provided", async () => {
    const { pool } = makePool([
      { match: SELECT_RUNNING, rows: [{ id: "sess-orphan" }] },
      { match: SELECT_MAX_SEQ, rows: [{ max: "5" }] },
    ]);
    const redis = makeRedis({});
    const published: string[] = [];
    const bus = {
      publish: (env: { message_type: string }) => published.push(env.message_type),
      subscribe: () => () => undefined,
      subscriberCount: () => 0,
      publishSide: () => undefined,
      subscribeSide: () => () => undefined,
      shutdown: () => undefined,
    };

    await recoverOrphanedAgentSessions({ pool, redis, bus });

    expect(published).toEqual(["error", "lifecycle"]);
  });

  test("schedules failed push only for the committed orphan CAS winner and guards callback failure", async () => {
    const { pool } = makePool([
      { match: SELECT_RUNNING, rows: [{ id: "sess-orphan" }] },
      { match: SELECT_MAX_SEQ, rows: [{ max: "5" }] },
    ]);
    const transitions: string[] = [];
    const errors: string[] = [];
    const result = await recoverOrphanedAgentSessions({
      pool,
      redis: makeRedis({}),
      onPushTerminalTransition: async (transition) => {
        transitions.push(transition.outcome);
        throw new Error("notification unavailable");
      },
      logger: {
        info: () => undefined,
        error: (message) => errors.push(message),
      },
    });
    expect(result.marked_error).toBe(1);
    expect(transitions).toEqual(["failed"]);
    expect(errors).toEqual(["orphan web push settlement failed"]);
  });

  test("scheduled orphan completion is accounted once and its push is suppressed", async () => {
    const { pool } = makePool([
      { match: SELECT_RUNNING, rows: [{ id: "sess-orphan" }] },
      { match: SELECT_MAX_SEQ, rows: [{ max: "5" }] },
    ]);
    let executionStatus = "enqueued";
    let finished = false;
    let sends = 0;
    const handleCrash = createCrashTerminalTransitionHandler({
      pool: {
        query: async () => {
          executionStatus = "failed";
          finished = true;
          return { rows: [], rowCount: 1 };
        },
      } as unknown as PgPool,
      notifyTaskSettled: () => {
        if (!finished) sends += 1;
      },
    });

    const result = await recoverOrphanedAgentSessions({
      pool,
      redis: makeRedis({}),
      onPushTerminalTransition: handleCrash,
    });

    expect(result.marked_error).toBe(1);
    expect({ executionStatus, finished, sends }).toEqual({ executionStatus: "failed", finished: true, sends: 0 });
  });
});

describe("createOrphanSessionRecoveryDaemon", () => {
  test("invokes sweep on interval; stop() halts further ticks", async () => {
    const { pool } = makePool([{ match: SELECT_RUNNING, rows: [] }]);
    const redis = makeRedis({});
    let calls = 0;
    const origQuery = pool.query.bind(pool);
    pool.query = (async (sql: string, params?: unknown[]) => {
      if (SELECT_RUNNING(sql)) calls++;
      return origQuery(sql, params);
    }) as typeof pool.query;

    const daemon = createOrphanSessionRecoveryDaemon({ pool, redis }, { intervalMs: 25, minIdleMs: 0 });
    daemon.start();
    // Wait for two ticks rather than a fixed 90 ms: on a loaded CI runner a 25 ms interval can
    // fire once in 90 ms, which failed the assertion without any bug in the daemon.
    const deadline = Date.now() + 5_000;
    while (calls < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    daemon.stop();
    const callsAfterStop = calls;
    await new Promise((r) => setTimeout(r, 60));

    expect(calls).toBeGreaterThanOrEqual(2);
    expect(calls).toBe(callsAfterStop); // no further ticks after stop()
  });
});
