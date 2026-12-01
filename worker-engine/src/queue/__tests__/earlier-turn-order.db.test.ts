/**
 * Production 2026-11-05, replayed over real PostgreSQL rows and a real Redis queue.
 *
 * A project-chat post's turn claimed the chat and wrote its user row, then a project-VM drain
 * deferred its job with a delay, leaving the chat `queued` under that claim. A later post was
 * dequeued first. Before the fix it took the chat and ran; the earlier post ran last, after a
 * newer user row, and its settlement could never end the chat, which stayed `running` with no
 * job until the orphan sweep marked it failed.
 *
 * Proven here: the real queue does hand the later post out first; the later post sees the earlier
 * one still queued and waits; once the earlier turn ran and was acknowledged, both turns settle
 * the chat in order and it ends `idle`. A payload left behind without queue membership never
 * holds a chat. The last case shows, on real rows, why the order matters: an earlier turn settling
 * after a newer user row cannot own the chat, and that acknowledgement is no longer silent.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import { getTestPool, isDbReachable, isRedisReachable, type PgPool } from "@/__tests__/setup.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import { syncTaskStatusFromSession } from "@/agent/task-status-sync.ts";
import type { AgentTurnJobPayload } from "../agent-turn-contract.ts";
import { enqueueAgentTurn } from "../agent-worker.ts";
import { createAgentWorkerLifecycle } from "../agent-worker-lifecycle.ts";
import { createQueueManager } from "../queue-manager.ts";
import { earlierQueuedDelivery } from "../queued-delivery-guard.ts";
import { refreshQueuedTurnClaim } from "../queued-turn-ownership.ts";
import { settleTurnTerminally, type WorkerTerminalSettlementContext } from "../terminal-session-settlement.ts";
import { resetQueueKeys } from "./reset-queue-keys.ts";

const DB_AVAILABLE = await isDbReachable();
const REDIS_AVAILABLE = DB_AVAILABLE && (await isRedisReachable());
// The logical DB goes in the URL: ioredis lets a URL's own database win over the `db` option.
const isolatedRedisUrl = new URL(process.env.REDIS_URL ?? "redis://localhost:6379");
isolatedRedisUrl.pathname = "/13";
const redis = new Redis(isolatedRedisUrl.toString(), { lazyConnect: true, maxRetriesPerRequest: 1 });
redis.on("error", () => undefined);
afterAll(() => redis.disconnect());

/** The chat the moment the earlier post's drain deferral restored `queued` under its claim. */
async function seedDeferredEarlierPost(pool: PgPool) {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const earlierPost = randomUUID();
  const laterPost = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'order', $2)`, [teamId, `order-${teamId}`]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'owner', $3)`, [
    userId,
    `${userId}@test.local`,
    teamId,
  ]);
  await pool.query(
    `INSERT INTO tasks (id, title, team_id, created_by, status) VALUES ($1, 'order', $2, $3, 'running')`,
    [taskId, teamId, userId],
  );
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, provider_options)
     VALUES ($1, $2, 'claude', $3, 'queued', $4::jsonb)`,
    [sessionId, taskId, `/tmp/${taskId}`, JSON.stringify({ studio_turn_claim_message_id: earlierPost })],
  );
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, 1, 'user', 'message', $3::jsonb, now())`,
    [
      earlierPost,
      sessionId,
      JSON.stringify({ type: "message", role: "user", text: "A correction", author: { id: userId } }),
    ],
  );
  const cleanup = async () => {
    await pool.query(`DELETE FROM agent_messages WHERE session_id = $1`, [sessionId]);
    await pool.query(`DELETE FROM agent_sessions WHERE id = $1`, [sessionId]);
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  };
  return { userId, taskId, sessionId, earlierPost, laterPost, cleanup };
}

function postPayload(chat: { sessionId: string; taskId: string; userId: string }, messageId: string, text: string) {
  return {
    sessionId: chat.sessionId,
    taskId: chat.taskId,
    messageId,
    queuedUserMessage: text,
    queuedUserAuthor: { id: chat.userId },
    acceptedAtStopGeneration: 0,
  } as AgentTurnJobPayload;
}

function workerContext(pool: PgPool, warnings: string[]): WorkerTerminalSettlementContext {
  const store = createAgentSessionStore(pool);
  const bus = { publish: () => undefined };
  const log = { info() {}, debug() {}, error() {}, warn: (message: string) => void warnings.push(message) };
  return {
    owner: "worker",
    recordActivation: null,
    store,
    ...createAgentWorkerLifecycle({ store, bus: bus as never, log: log as never }),
    syncTaskStatus: ({ taskId, sessionStatus }) => syncTaskStatusFromSession(pool, taskId, sessionStatus),
    publishEnvelope: bus.publish,
    log,
  };
}

function successfulTurn(chat: { sessionId: string; taskId: string }, turnId: string) {
  return {
    kind: "live_turn" as const,
    activationUserId: null,
    turnId,
    sessionId: chat.sessionId,
    taskId: chat.taskId,
    status: "idle" as const,
    pushOutcome: null,
    operationalFailure: false,
    sawPersistedFailureEvent: false,
    failureMessage: null,
    interrupted: false,
    failed: false,
    needsWork: false,
    budgetStopped: false,
    markTurnOutcomeRecorded: () => undefined,
    markBudgetPauseFinalized: () => undefined,
    requestBudgetDecision: async () => undefined,
  };
}

async function writeLaterPostRow(pool: PgPool, chat: { sessionId: string; laterPost: string; userId: string }) {
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, (SELECT MAX(seq) + 1 FROM agent_messages WHERE session_id = $2), 'user', 'message', $3::jsonb, now())`,
    [
      chat.laterPost,
      chat.sessionId,
      JSON.stringify({ type: "message", role: "user", text: "One more rule", author: { id: chat.userId } }),
    ],
  );
}

async function chatState(pool: PgPool, sessionId: string) {
  const session = await pool.query<{ status: string }>(`SELECT status FROM agent_sessions WHERE id = $1`, [sessionId]);
  const lifecycles = await pool.query<{ status: string }>(
    `SELECT content->>'status' AS status FROM agent_messages
      WHERE session_id = $1 AND message_type = 'lifecycle' ORDER BY seq`,
    [sessionId],
  );
  return { session: session.rows[0]?.status, lifecycles: lifecycles.rows.map((row) => row.status) };
}

describe.skipIf(!REDIS_AVAILABLE)("a chat's earlier deferred turn and a later delivery", () => {
  test("the later delivery waits, then both turns settle the chat in order and it ends idle", async () => {
    if (redis.status === "wait") await redis.connect();
    await resetQueueKeys(redis);
    const pool = await getTestPool();
    const chat = await seedDeferredEarlierPost(pool);
    const queue = createQueueManager(redis, { global_max_active: 4, poll_interval_ms: 50 });
    const store = createAgentSessionStore(pool);
    const queuedJob = (jobId: string) => {
      if (!queue.getQueuedJob) throw new Error("the real queue manager reads queued jobs");
      return queue.getQueuedJob(jobId);
    };
    const laterDelivery = async () => {
      const session = await store.getById(chat.sessionId);
      if (!session) throw new Error("seeded session is missing");
      return earlierQueuedDelivery({
        payload: { messageId: chat.laterPost, sessionId: chat.sessionId },
        session,
        loadMessages: () => store.loadMessages(chat.sessionId),
        queuedJob,
      });
    };
    try {
      // The earlier post was picked up, then deferred by the drain the way the worker defers it.
      await enqueueAgentTurn(queue, postPayload(chat, chat.earlierPost, "A correction"));
      const earlier = await queue.dequeue();
      expect(earlier?.id).toBe(chat.earlierPost);
      await queue.defer(chat.earlierPost, earlier?.claim_token ?? "", { delayMs: 5_000 });
      // The later post arrives and the real queue hands it out first: it must wait.
      await enqueueAgentTurn(queue, postPayload(chat, chat.laterPost, "One more rule"));
      const later = await queue.dequeue();
      expect(later?.id).toBe(chat.laterPost);
      await expect(laterDelivery()).resolves.toBe(chat.earlierPost);

      // The earlier turn runs and settles: its row is still the latest, so it owns the chat.
      await pool.query(`UPDATE agent_sessions SET status = 'running' WHERE id = $1`, [chat.sessionId]);
      const ctx = workerContext(pool, []);
      await expect(settleTurnTerminally(ctx, successfulTurn(chat, chat.earlierPost))).resolves.toMatchObject({
        ownsTerminalSettlement: true,
        effectiveTerminalStatus: "idle",
      });
      await queue.ack(chat.earlierPost);

      // Now the later post may take the chat, and it owns its own settlement.
      await expect(laterDelivery()).resolves.toBeNull();
      await writeLaterPostRow(pool, chat);
      await expect(
        refreshQueuedTurnClaim({
          pool,
          sessionId: chat.sessionId,
          turnId: chat.laterPost,
          priorClaim: chat.earlierPost,
        }),
      ).resolves.toBe(true);
      await pool.query(`UPDATE agent_sessions SET status = 'running' WHERE id = $1`, [chat.sessionId]);
      await expect(settleTurnTerminally(ctx, successfulTurn(chat, chat.laterPost))).resolves.toMatchObject({
        ownsTerminalSettlement: true,
        effectiveTerminalStatus: "idle",
      });
      expect(await chatState(pool, chat.sessionId)).toEqual({ session: "idle", lifecycles: ["idle", "idle"] });
    } finally {
      await resetQueueKeys(redis);
      await chat.cleanup();
    }
  });

  test("a charged retry keeps the earlier job queued at every step, so a later delivery never sees a gap", async () => {
    if (redis.status === "wait") await redis.connect();
    await resetQueueKeys(redis);
    const jobId = randomUUID();
    // Observe the job's queue membership after every index write the queue makes.
    const membership: boolean[] = [];
    const observed = new Proxy(redis, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        if (property !== "zadd" && property !== "srem" && property !== "zrem") return value.bind(target);
        return async (...args: unknown[]) => {
          const result = await (value as (...callArgs: unknown[]) => Promise<unknown>).apply(target, args);
          const [pendingScore, active] = await Promise.all([
            target.zscore("queue:pending", jobId),
            target.sismember("queue:active_set", jobId),
          ]);
          membership.push(pendingScore !== null || active === 1);
          return result;
        };
      },
    });
    const queue = createQueueManager(observed, { global_max_active: 4, poll_interval_ms: 50 });
    try {
      await queue.enqueue({
        id: jobId,
        run_id: "session-1",
        session_key: "agent:session-1",
        priority: "normal",
        payload: { kind: "agent_turn" },
        created_at: new Date(),
      });
      expect((await queue.dequeue())?.id).toBe(jobId);
      membership.length = 0;
      await queue.nack(jobId, { delayMs: 5_000 });
      expect(membership.length).toBeGreaterThan(0);
      expect(membership.every(Boolean)).toBe(true);
      expect(await queue.getQueuedJob?.(jobId)).not.toBeNull();
    } finally {
      await resetQueueKeys(redis);
    }
  });

  test("a payload left behind without queue membership never holds the chat", async () => {
    if (redis.status === "wait") await redis.connect();
    await resetQueueKeys(redis);
    const pool = await getTestPool();
    const chat = await seedDeferredEarlierPost(pool);
    const queue = createQueueManager(redis, { global_max_active: 4, poll_interval_ms: 50 });
    try {
      // `ack` leaves the pending and active sets before it deletes the payload; a worker lost in
      // between leaves the payload alone until its TTL.
      await enqueueAgentTurn(queue, postPayload(chat, chat.earlierPost, "A correction"));
      await redis.zrem("queue:pending", chat.earlierPost);
      expect(await queue.getJob?.(chat.earlierPost)).not.toBeNull();
      const session = await createAgentSessionStore(pool).getById(chat.sessionId);
      if (!session) throw new Error("seeded session is missing");
      await expect(
        earlierQueuedDelivery({
          payload: { messageId: chat.laterPost, sessionId: chat.sessionId },
          session,
          loadMessages: async () => [],
          queuedJob: (jobId) => queue.getQueuedJob?.(jobId) ?? Promise.resolve(null),
        }),
      ).resolves.toBeNull();
    } finally {
      await resetQueueKeys(redis);
      await chat.cleanup();
    }
  });
});

describe.skipIf(!DB_AVAILABLE)("an earlier turn that settles after a newer user row", () => {
  test("cannot own the chat, and its acknowledgement says so", async () => {
    const pool = await getTestPool();
    const chat = await seedDeferredEarlierPost(pool);
    try {
      // What happened in production: the later post wrote its row and ran first, then the
      // earlier one ran last under a claim moved back to it.
      await writeLaterPostRow(pool, chat);
      await pool.query(`UPDATE agent_sessions SET status = 'running' WHERE id = $1`, [chat.sessionId]);
      const warnings: string[] = [];
      const settlement = await settleTurnTerminally(
        workerContext(pool, warnings),
        successfulTurn(chat, chat.earlierPost),
      );

      expect(settlement).toMatchObject({ ownsTerminalSettlement: false, ackSafe: true });
      expect((await chatState(pool, chat.sessionId)).session).toBe("running");
      expect(warnings).toContain("live turn ended without settling its session");
    } finally {
      await chat.cleanup();
    }
  });
});
