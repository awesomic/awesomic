import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { createChatEventBus } from "@/agent/chat-event-bus.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import { deriveAgentMessageId } from "@/agent/turn-start.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createAgentMessageHandler } from "../agent-message.ts";

/**
 * The message route stamps a chat's first message with the session's durable
 * Stop count, the same way it stamps a follow-up. The worker's queued-delivery
 * guard reads that stamp, but its tests hand-build the payload, so only this
 * suite fails when either first-message enqueue stops writing it.
 */

const DB_REACHABLE = await isDbReachable();
const TEST_ENV = { CURSOR_ROUTING_ENABLED: "false", ANTHROPIC_API_KEY: "test-placeholder-never-sent" } as const;

type EnqueuedTurn = { messageId: string; acceptedAtStopGeneration?: number; queuedUserMessage?: string };

function recordingQueue() {
  const calls: EnqueuedTurn[] = [];
  return {
    calls,
    enqueueAgentTurn: async (input: EnqueuedTurn) => {
      calls.push(input);
    },
    findAcceptedAgentTurn: async () => null,
  };
}

function post(taskId: string, content: string, idempotencyKey?: string): Request {
  return new Request("http://test/agent/message", {
    method: "POST",
    headers: { "content-type": "application/json", ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}) },
    body: JSON.stringify({ taskId, content }),
  });
}

describe.skipIf(!DB_REACHABLE)("first-message Stop count at the message route", () => {
  let pool: PgPool;
  let taskId: string;
  let ctx: AuthContext;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    // Native claude routing, whatever a developer .env says. Route admission only
    // checks that a claude credential is configured; the recording queue means no
    // provider is ever called, so a placeholder is enough.
    for (const [key, value] of Object.entries(TEST_ENV)) {
      savedEnv[key] = process.env[key];
      process.env[key] = value;
    }
    pool = await getTestPool();
    const teamId = randomUUID();
    const userId = randomUUID();
    taskId = randomUUID();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'stop-count', $2)`, [teamId, `stop-${teamId}`]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'stop-count', $3)`,
      [userId, `stop-${userId}@test.local`, teamId],
    );
    await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'stop-count', $2, $3)`, [
      taskId,
      teamId,
      userId,
    ]);
    ctx = {
      userId,
      email: "stop-count@example.test",
      name: "stop-count",
      userRole: "user",
      sessionToken: "token",
      teamId,
      teamName: "stop-count",
      teamRole: "member",
    };
  });

  beforeEach(async () => {
    await pool.query(`DELETE FROM agent_sessions WHERE task_id = $1`, [taskId]);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("a first message carries the count, and one sent after a counted Pause carries the higher count", async () => {
    const store = createAgentSessionStore(pool);
    const queue = recordingQueue();
    const handler = createAgentMessageHandler(pool, store, queue, createChatEventBus());

    expect((await handler(post(taskId, "first"), ctx)).status).toBe(202);
    expect(queue.calls.at(-1)).toMatchObject({ acceptedAtStopGeneration: 0 });
    const session = await store.getByTask(taskId);
    if (!session) throw new Error("session was not created");

    // Pause while that message still waits: the press is counted, the chat reads stopped.
    await store.recordStop?.(session.id);
    await store.setStatus(session.id, "interrupted");
    expect((await handler(post(taskId, "sent after Pause"), ctx)).status).toBe(202);
    expect(queue.calls.at(-1)).toMatchObject({ acceptedAtStopGeneration: 1 });
    expect(queue.calls.at(-1)).not.toHaveProperty("queuedUserMessage");
    await store.setStatus(session.id, "idle");
  });

  test("a keyed retry of a queued first message that was never saved carries the count", async () => {
    const store = createAgentSessionStore(pool);
    const queue = recordingQueue();
    const handler = createAgentMessageHandler(pool, store, queue, createChatEventBus());

    expect((await handler(post(taskId, "lost first"), ctx)).status).toBe(202);
    const session = await store.getByTask(taskId);
    if (!session) throw new Error("session was not created");
    // A claim that queued the session but never saved its message, then a Pause.
    await pool.query(`DELETE FROM agent_messages WHERE session_id = $1`, [session.id]);
    await store.recordStop?.(session.id);

    const res = await handler(post(taskId, "retried first", "keyed-first-turn"), ctx);
    expect(res.status).toBe(202);
    expect(queue.calls.at(-1)).toMatchObject({
      messageId: deriveAgentMessageId(taskId, "keyed-first-turn"),
      acceptedAtStopGeneration: 1,
    });
    expect(queue.calls.at(-1)).not.toHaveProperty("queuedUserMessage");
    await store.setStatus(session.id, "idle");
  });
});
