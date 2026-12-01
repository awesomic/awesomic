/**
 * Rows written into a chat's live turn from a worker that does not run it,
 * against real Postgres. Two workers share one database and one (in-memory)
 * Redis; the turn runs on worker A and numbers its rows from its own counter,
 * exactly as `loop.ts` does, while the question arrives on worker B the way a
 * sandboxed agent's studio-tools broker call does, and the answer the way the
 * answer route does.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import {
  type AgentExternalEventInput,
  type AgentExternalEventRegistry,
  createAgentExternalEventRegistry,
} from "@/agent/event-registry.ts";
import { withLiveTurnRelay } from "@/agent/live-turn-relay.ts";
import { markQuestionResumeQueued } from "@/agent/question-handoff.ts";
import {
  type AgentQuestionRuntime,
  answer,
  createAgentQuestionAnswerRegistry,
  createQuestion,
} from "@/agent/questions.ts";
import { FakeRedis } from "@/agent/run-agent/__tests__/fake-redis.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import { SOMIC_SECRET_ENC_KEY_ENV } from "@/secrets/key-material.ts";
import type { AgentEventEnvelope, AgentEventPayload, AgentEventType } from "@/shared/types/events.ts";

const DB_AVAILABLE = await isDbReachable();
const quietLog = { warn: () => undefined };
let savedKey: string | undefined;

beforeAll(() => {
  savedKey = process.env[SOMIC_SECRET_ENC_KEY_ENV];
  process.env[SOMIC_SECRET_ENC_KEY_ENV] = "a".repeat(64);
});
afterAll(() => {
  if (savedKey === undefined) delete process.env[SOMIC_SECRET_ENC_KEY_ENV];
  else process.env[SOMIC_SECRET_ENC_KEY_ENV] = savedKey;
});

async function seedRunningSession(pool: PgPool) {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'question relay', $2)`, [
    teamId,
    `question-relay-${teamId}`,
  ]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'owner', $3)`, [
    userId,
    `${userId}@test.local`,
    teamId,
  ]);
  await pool.query(
    `INSERT INTO tasks (id, title, team_id, created_by, status) VALUES ($1, 'question relay', $2, $3, 'running')`,
    [taskId, teamId, userId],
  );
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status) VALUES ($1, $2, 'codex', $3, 'running')`,
    [sessionId, taskId, `/tmp/${taskId}`],
  );
  return {
    teamId,
    taskId,
    sessionId,
    cleanup: async () => {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
      await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
      await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    },
  };
}

/** One worker process: its own event registry and question runtime, sharing the database and Redis. */
async function startWorker(pool: PgPool, redis: FakeRedis) {
  const eventRegistry = createAgentExternalEventRegistry();
  const published: AgentEventEnvelope[] = [];
  const runtime: AgentQuestionRuntime = await withLiveTurnRelay(
    {
      pool,
      store: createAgentSessionStore(pool),
      bus: { publish: (event: AgentEventEnvelope) => void published.push(event) } as unknown as ChatEventBus,
      answerRegistry: createAgentQuestionAnswerRegistry(),
      eventRegistry,
      publicAppUrl: "https://studio.test",
    },
    {
      subscriber: redis.subscriber(),
      publisher: {
        publish: (channel, message) => redis.publish(channel, message),
        rpush: (key, value) => redis.rpush(key, value),
        expire: () => redis.expire(),
        set: (key, value, mode, ttlMs) => redis.set(key, value, mode, ttlMs),
        get: (key) => redis.get(key),
        eval: (script, numKeys, key, ...args) => redis.eval(script, numKeys, key, args[0] as string, args[1]),
        duplicate: () => redis.blocking(),
      },
      log: quietLog,
    },
  );
  // Turns register in the runtime's registry: the relay's, which keeps their owner keys.
  return { runtime, eventRegistry: runtime.eventRegistry as AgentExternalEventRegistry, published };
}

/**
 * A live turn as `loop.ts` registers it: every row is numbered from the turn's own
 * counter when it is produced, and saved later through the session store.
 */
function startLiveTurn(worker: Awaited<ReturnType<typeof startWorker>>, sessionId: string, startSeq: number) {
  let seq = startSeq;
  const pushed: AgentEventEnvelope[] = [];
  const envelope = (input: AgentExternalEventInput): AgentEventEnvelope => ({
    id: input.id ?? randomUUID(),
    session_id: sessionId,
    seq: ++seq,
    role: input.role,
    message_type: input.type,
    content: input.content,
    parent_id: input.parentId ?? null,
    subagent_id: input.subagentId ?? null,
    created_at: new Date(),
  });
  const unregister = worker.eventRegistry.register(
    sessionId,
    (input) => {
      const env = envelope(input);
      pushed.push(env);
      return env;
    },
    envelope,
    (envelopes) => void pushed.push(...envelopes),
  );
  return {
    pushed,
    unregister,
    next: (type: AgentEventType, content: AgentEventPayload, role: AgentEventEnvelope["role"] = "assistant") =>
      envelope({ role, type, content }),
  };
}

async function transcript(pool: PgPool, sessionId: string) {
  const rows = await pool.query<{ seq: number; message_type: string }>(
    `SELECT seq, message_type FROM agent_messages WHERE session_id = $1 ORDER BY seq`,
    [sessionId],
  );
  return rows.rows.map((row) => [Number(row.seq), row.message_type]);
}

const QUESTION = {
  toolUseId: "call_question",
  header: "Layout",
  question: "Which layout should the page use?",
  options: [
    { id: "grid", label: "Grid", description: "Cards in a grid" },
    { id: "list", label: "List", description: "One column" },
  ],
};

describe.skipIf(!DB_AVAILABLE)("question asked on a worker that does not run the live turn", () => {
  test("the turn's own rows survive: the card takes its numbers from the turn, not from the table", async () => {
    const pool = await getTestPool();
    const ids = await seedRunningSession(pool);
    const redis = new FakeRedis();
    const workerA = await startWorker(pool, redis);
    const workerB = await startWorker(pool, redis);
    const store = createAgentSessionStore(pool);
    const turn = startLiveTurn(workerA, ids.sessionId, 0);
    try {
      // The reply is shown live and saved only when the turn ends; the tool call is saved now.
      const reply = turn.next("message", { type: "message", role: "assistant", text: "Let me ask first." });
      const toolUse = turn.next("tool_use", {
        type: "tool_use",
        toolUseId: "call_question",
        toolName: "mcp__somic_user__ask_user_question",
        input: {},
      });
      await store.appendMessage(toolUse);

      const question = await createQuestion(workerB.runtime, {
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        ...QUESTION,
      });

      const toolResult = turn.next("tool_result", {
        type: "tool_result",
        toolUseId: "call_question",
        output: "The question is now shown to the user.",
        isError: false,
      });
      await store.appendMessage(toolResult);
      await store.appendMessage(reply);

      expect(await transcript(pool, ids.sessionId)).toEqual([
        [1, "message"],
        [2, "tool_use"],
        [3, "agent_question"],
        [4, "lifecycle"],
        [5, "tool_result"],
      ]);
      expect(question.askedMessageId).not.toBeNull();
      // The card reached the chat through the turn's own ordered event queue, not around it.
      expect(turn.pushed.map((env) => [env.seq, env.message_type])).toEqual([
        [3, "agent_question"],
        [4, "lifecycle"],
      ]);
      expect(workerB.published).toEqual([]);
    } finally {
      turn.unregister();
      await ids.cleanup();
    }
  });

  test("the card is saved while the turn's next row is still being written (Production's Failed to create agent question)", async () => {
    const pool = await getTestPool();
    const ids = await seedRunningSession(pool);
    const redis = new FakeRedis();
    const workerA = await startWorker(pool, redis);
    const workerB = await startWorker(pool, redis);
    const turn = startLiveTurn(workerA, ids.sessionId, 0);
    const turnWriter = await pool.connect();
    try {
      // The turn's tool-call row is being inserted when the question arrives.
      const toolUse = turn.next("tool_use", {
        type: "tool_use",
        toolUseId: "call_question",
        toolName: "mcp__somic_user__ask_user_question",
        input: {},
      });
      await turnWriter.query("BEGIN");
      await turnWriter.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
         VALUES ($1, $2, $3, 'assistant', 'tool_use', $4::jsonb, now())`,
        [toolUse.id, ids.sessionId, toolUse.seq, JSON.stringify(toolUse.content)],
      );

      const asked = createQuestion(workerB.runtime, { sessionId: ids.sessionId, taskId: ids.taskId, ...QUESTION }).then(
        (question) => ({ ok: true as const, question }),
        (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }),
      );
      // Let the handoff reach the session lock the uncommitted insert holds, then commit the turn's row.
      for (let waited = 0; waited < 5_000; waited += 25) {
        const blocked = await pool.query<{ n: number }>(
          `SELECT COUNT(*)::int AS n FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND query LIKE '%pending_agent_questions%'`,
        );
        if ((blocked.rows[0]?.n ?? 0) > 0) break;
        await Bun.sleep(25);
      }
      await turnWriter.query("COMMIT");

      const outcome = await asked;
      expect(outcome).toEqual({ ok: true, question: expect.objectContaining({ status: "pending" }) });
      expect(await transcript(pool, ids.sessionId)).toEqual([
        [1, "tool_use"],
        [2, "agent_question"],
        [3, "lifecycle"],
      ]);
    } finally {
      turnWriter.release();
      turn.unregister();
      await ids.cleanup();
    }
  });

  test("the person's answer, saved on another worker while the asking turn finishes, keeps the turn's closing reply", async () => {
    const pool = await getTestPool();
    const ids = await seedRunningSession(pool);
    const redis = new FakeRedis();
    const workerA = await startWorker(pool, redis);
    const workerB = await startWorker(pool, redis);
    const store = createAgentSessionStore(pool);
    const turn = startLiveTurn(workerA, ids.sessionId, 0);
    try {
      await store.appendMessage(
        turn.next("tool_use", {
          type: "tool_use",
          toolUseId: "call_question",
          toolName: "mcp__somic_user__ask_user_question",
          input: {},
        }),
      );
      const question = await createQuestion(workerB.runtime, {
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        ...QUESTION,
      });
      await store.appendMessage(
        turn.next("tool_result", {
          type: "tool_result",
          toolUseId: "call_question",
          output: "The question is now shown to the user.",
          isError: false,
        }),
      );
      // The agent's closing sentence is shown live and saved only when the turn ends.
      const closing = turn.next("message", { type: "message", role: "assistant", text: "Waiting for your choice." });

      // The person picks an option at once; the answer route runs on worker B.
      await answer(workerB.runtime, { sessionId: ids.sessionId, questionId: question.id, selectedOptionIds: ["grid"] });
      await markQuestionResumeQueued(pool, ids.sessionId, ids.taskId, workerB.runtime);
      await store.appendMessage(closing);

      expect(await transcript(pool, ids.sessionId)).toEqual([
        [1, "tool_use"],
        [2, "agent_question"],
        [3, "lifecycle"],
        [4, "tool_result"],
        [5, "message"],
        [6, "agent_answer"],
        [7, "lifecycle"],
      ]);
      // The answer and the queued row reached the chat through the turn's own stream.
      expect(turn.pushed.map((env) => [env.seq, env.message_type])).toEqual([
        [2, "agent_question"],
        [3, "lifecycle"],
        [6, "agent_answer"],
        [7, "lifecycle"],
      ]);
      expect(workerB.published).toEqual([]);
    } finally {
      turn.unregister();
      await ids.cleanup();
    }
  });

  test("a replayed answer on another worker never reaches the turn that answer resumed", async () => {
    const pool = await getTestPool();
    const ids = await seedRunningSession(pool);
    const redis = new FakeRedis();
    const workerA = await startWorker(pool, redis);
    const workerB = await startWorker(pool, redis);
    const store = createAgentSessionStore(pool);
    try {
      const question = await createQuestion(workerB.runtime, {
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        ...QUESTION,
      });
      const first = await answer(workerB.runtime, {
        sessionId: ids.sessionId,
        questionId: question.id,
        selectedOptionIds: ["grid"],
        studioMediaPolicy: { kind: "standard" },
        provider: "codex",
        payerTeamId: ids.teamId,
      });
      expect(first.effectOwner).toBe(true);
      // The answer resumed a turn, now running on worker A.
      const turn = startLiveTurn(workerA, ids.sessionId, await store.latestSeq(ids.sessionId));
      try {
        // The same choice arrives again on worker B, without the first one's execution context,
        // so the answered question's stored row does not match it exactly: the repair branch.
        await answer(workerB.runtime, {
          sessionId: ids.sessionId,
          questionId: question.id,
          selectedOptionIds: ["grid"],
        });
        expect(turn.pushed).toEqual([]);
      } finally {
        turn.unregister();
      }
      const answers = await pool.query<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM agent_messages WHERE session_id = $1 AND message_type = 'agent_answer'`,
        [ids.sessionId],
      );
      expect(answers.rows[0]?.n).toBe(1);
    } finally {
      await ids.cleanup();
    }
  });

  test("two submits of the same answer during a live turn on a third worker store it once, in the turn's numbering", async () => {
    const pool = await getTestPool();
    const ids = await seedRunningSession(pool);
    const redis = new FakeRedis();
    const workerA = await startWorker(pool, redis);
    const workerB = await startWorker(pool, redis);
    const workerC = await startWorker(pool, redis);
    const store = createAgentSessionStore(pool);
    const turn = startLiveTurn(workerA, ids.sessionId, 0);
    try {
      await store.appendMessage(
        turn.next("tool_use", {
          type: "tool_use",
          toolUseId: "call_question",
          toolName: "mcp__somic_user__ask_user_question",
          input: {},
        }),
      );
      const question = await createQuestion(workerB.runtime, {
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        ...QUESTION,
      });
      // The agent's closing sentence is shown live and saved only when the turn ends.
      const closing = turn.next("message", { type: "message", role: "assistant", text: "Waiting for your choice." });

      // Worker B wins the claim; its own save of the answer row is held while worker C repeats the submit.
      let reachedSave!: () => void;
      const saveReached = new Promise<void>((resolve) => {
        reachedSave = resolve;
      });
      let releaseSave!: () => void;
      const saveReleased = new Promise<void>((resolve) => {
        releaseSave = resolve;
      });
      const heldStore = {
        ...workerB.runtime.store,
        appendMessageIfAbsent: async (envelope: AgentEventEnvelope) => {
          reachedSave();
          await saveReleased;
          const saved = await store.appendMessageIfAbsent?.(envelope);
          if (!saved) throw new Error("the session store cannot prove an insert");
          return saved;
        },
      };
      const winner = answer(
        { ...workerB.runtime, store: heldStore },
        { sessionId: ids.sessionId, questionId: question.id, selectedOptionIds: ["grid"] },
      );
      await saveReached;
      await answer(workerC.runtime, { sessionId: ids.sessionId, questionId: question.id, selectedOptionIds: ["grid"] });
      releaseSave();
      await winner;

      // The turn saves what it was handed, then its closing sentence; nothing collides.
      for (const envelope of turn.pushed) await store.appendMessage(envelope);
      await store.appendMessage(closing);

      expect(await transcript(pool, ids.sessionId)).toEqual([
        [1, "tool_use"],
        [2, "agent_question"],
        [3, "lifecycle"],
        [4, "message"],
        [5, "agent_answer"],
      ]);
      expect(turn.pushed.filter((env) => env.message_type === "agent_answer")).toHaveLength(1);
      expect(workerC.published).toEqual([]);
    } finally {
      turn.unregister();
      await ids.cleanup();
    }
  });

  test("with no live turn on any worker the card is numbered from the table", async () => {
    const pool = await getTestPool();
    const ids = await seedRunningSession(pool);
    const redis = new FakeRedis();
    await startWorker(pool, redis);
    const workerB = await startWorker(pool, redis);
    try {
      await createAgentSessionStore(pool).appendMessage({
        id: randomUUID(),
        session_id: ids.sessionId,
        seq: 1,
        role: "user",
        message_type: "message",
        content: { type: "message", role: "user", text: "Build the page" },
        parent_id: null,
        subagent_id: null,
        created_at: new Date(),
      });

      await createQuestion(workerB.runtime, { sessionId: ids.sessionId, taskId: ids.taskId, ...QUESTION });

      expect(await transcript(pool, ids.sessionId)).toEqual([
        [1, "message"],
        [2, "agent_question"],
        [3, "lifecycle"],
      ]);
      expect(workerB.published.map((env) => [env.seq, env.message_type])).toEqual([
        [2, "agent_question"],
        [3, "lifecycle"],
      ]);
    } finally {
      await ids.cleanup();
    }
  });
});
