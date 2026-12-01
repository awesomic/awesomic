import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { BudgetPauseSnapshot } from "@/agent/budget-pause-snapshot.ts";
import { buildBudgetDecisionQuestion, SESSION_BUDGET_CONTINUE_OPTION_ID } from "@/agent/budget-question.ts";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import { createAgentExternalEventRegistry } from "@/agent/event-registry.ts";
import { markQuestionResumeQueued } from "@/agent/question-handoff.ts";
import {
  answer,
  createAgentQuestionAnswerRegistry,
  createQuestion,
  emitRunningLifecycle,
  listAnswerablePending,
  listPending,
} from "@/agent/questions.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";

const DB_AVAILABLE = await isDbReachable();

async function seedQuestionSession(pool: PgPool) {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'question handoff', $2)`, [
    teamId,
    `question-handoff-${teamId}`,
  ]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'owner', $3)`, [
    userId,
    `${userId}@test.local`,
    teamId,
  ]);
  await pool.query(
    `INSERT INTO tasks (id, title, team_id, created_by, status)
     VALUES ($1, 'question handoff', $2, $3, 'running')`,
    [taskId, teamId, userId],
  );
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
     VALUES ($1, $2, 'claude', $3, 'running')`,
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

function runtime(pool: PgPool, published: AgentEventEnvelope[]) {
  return {
    pool,
    store: createAgentSessionStore(pool),
    bus: { publish: (event: AgentEventEnvelope) => void published.push(event) } as unknown as ChatEventBus,
    answerRegistry: createAgentQuestionAnswerRegistry(),
    publicAppUrl: "https://studio.test",
  };
}

function failQuestionLifecycleInsert(pool: PgPool): PgPool {
  const interceptClient = (client: PoolClient): PoolClient =>
    new Proxy(client, {
      get(target, prop) {
        if (prop === "query") {
          return (sql: unknown, ...args: unknown[]) =>
            typeof sql === "string" &&
            ((sql.includes("UPDATE pending_agent_questions SET asked_message_id") as boolean) ||
              (sql.includes("INSERT INTO agent_messages") && sql.includes("awaiting_user")))
              ? Promise.reject(new Error("simulated question lifecycle insert failure"))
              : (target.query as (...queryArgs: unknown[]) => unknown).call(target, sql, ...args);
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  return new Proxy(pool, {
    get(target, prop) {
      if (prop === "connect") return async () => interceptClient(await target.connect());
      if (prop === "query") {
        return (sql: unknown, ...args: unknown[]) =>
          typeof sql === "string" &&
          (sql.includes("UPDATE pending_agent_questions SET asked_message_id") ||
            (sql.includes("INSERT INTO agent_messages") && sql.includes("awaiting_user")))
            ? Promise.reject(new Error("simulated question lifecycle insert failure"))
            : (target.query as (...queryArgs: unknown[]) => unknown).call(target, sql, ...args);
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as PgPool;
}

describe.skipIf(!DB_AVAILABLE)("agent question durable handoff", () => {
  test("commits the question card, waiting lifecycle, session, and task projection together before publishing", async () => {
    const pool = await getTestPool();
    const ids = await seedQuestionSession(pool);
    const published: AgentEventEnvelope[] = [];
    try {
      const question = await createQuestion(runtime(pool, published), {
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        header: "Direction",
        question: "Which direction?",
        options: [{ id: "a", label: "A", description: "Use A" }],
      });

      const rows = await pool.query<{ message_type: string; status: string | null }>(
        `SELECT message_type, content->>'status' AS status
           FROM agent_messages WHERE session_id = $1 ORDER BY seq`,
        [ids.sessionId],
      );
      const state = await pool.query<{ session_status: string; task_status: string; asked_message_id: string | null }>(
        `SELECT sessions.status AS session_status, tasks.status AS task_status, questions.asked_message_id::text
           FROM pending_agent_questions questions
           JOIN agent_sessions sessions ON sessions.id = questions.session_id
           JOIN tasks ON tasks.id = questions.task_id
          WHERE questions.id = $1`,
        [question.id],
      );

      expect(rows.rows).toEqual([
        { message_type: "agent_question", status: "pending" },
        { message_type: "lifecycle", status: "awaiting_user" },
      ]);
      expect(state.rows).toEqual([
        { session_status: "awaiting_user", task_status: "running", asked_message_id: question.askedMessageId },
      ]);
      expect(published.map((event) => [event.message_type, event.content])).toEqual([
        ["agent_question", expect.objectContaining({ questionId: question.id })],
        ["lifecycle", { type: "lifecycle", status: "awaiting_user" }],
      ]);
    } finally {
      await ids.cleanup();
    }
  });

  test("rolls back every question handoff write when the waiting lifecycle cannot be stored", async () => {
    const pool = await getTestPool();
    const ids = await seedQuestionSession(pool);
    const published: AgentEventEnvelope[] = [];
    try {
      await expect(
        createQuestion(runtime(failQuestionLifecycleInsert(pool), published), {
          sessionId: ids.sessionId,
          taskId: ids.taskId,
          header: "Direction",
          question: "Which direction?",
          options: [{ id: "a", label: "A", description: "Use A" }],
        }),
      ).rejects.toThrow("Failed to create agent question");

      expect(
        (await pool.query(`SELECT id FROM pending_agent_questions WHERE session_id = $1`, [ids.sessionId])).rows,
      ).toEqual([]);
      expect((await pool.query(`SELECT id FROM agent_messages WHERE session_id = $1`, [ids.sessionId])).rows).toEqual(
        [],
      );
      expect(
        (await pool.query<{ status: string }>(`SELECT status FROM agent_sessions WHERE id = $1`, [ids.sessionId])).rows,
      ).toEqual([{ status: "running" }]);
      expect(published).toEqual([]);
    } finally {
      await ids.cleanup();
    }
  });

  test("stores one queued lifecycle after the saved answer and writes nothing for queued or running retries", async () => {
    const pool = await getTestPool();
    const ids = await seedQuestionSession(pool);
    try {
      const answerRuntime = runtime(pool, []);
      const question = await createQuestion(answerRuntime, {
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        header: "Direction",
        question: "Which direction?",
        options: [{ id: "a", label: "A", description: "Use A" }],
      });
      await answer(answerRuntime, {
        sessionId: ids.sessionId,
        questionId: question.id,
        selectedOptionIds: ["a"],
        resolveLiveAnswer: false,
      });

      await markQuestionResumeQueued(pool, ids.sessionId, ids.taskId);
      await markQuestionResumeQueued(pool, ids.sessionId, ids.taskId);

      const rows = await pool.query<{ message_type: string; status: string | null }>(
        `SELECT message_type, content->>'status' AS status
           FROM agent_messages WHERE session_id = $1 ORDER BY seq`,
        [ids.sessionId],
      );
      expect(rows.rows.slice(-2)).toEqual([
        { message_type: "agent_answer", status: null },
        { message_type: "lifecycle", status: "queued" },
      ]);
      expect(rows.rows.filter((row) => row.status === "queued")).toHaveLength(1);
      expect(
        (await pool.query<{ status: string }>(`SELECT status FROM agent_sessions WHERE id = $1`, [ids.sessionId])).rows,
      ).toEqual([{ status: "queued" }]);

      await pool.query(`UPDATE agent_sessions SET status = 'running' WHERE id = $1`, [ids.sessionId]);
      await markQuestionResumeQueued(pool, ids.sessionId, ids.taskId);
      expect(
        (
          await pool.query<{ status: string }>(
            `SELECT content->>'status' AS status
               FROM agent_messages
              WHERE session_id = $1 AND message_type = 'lifecycle' AND content->>'status' = 'queued'`,
            [ids.sessionId],
          )
        ).rows,
      ).toEqual([{ status: "queued" }]);
      expect(
        (await pool.query<{ status: string }>(`SELECT status FROM agent_sessions WHERE id = $1`, [ids.sessionId])).rows,
      ).toEqual([{ status: "running" }]);
    } finally {
      await ids.cleanup();
    }
  });

  for (const stoppedStatus of ["interrupted", "error"] as const) {
    test(`marks an accepted answer queued after the session became ${stoppedStatus}`, async () => {
      const pool = await getTestPool();
      const ids = await seedQuestionSession(pool);
      try {
        await pool.query(`UPDATE agent_sessions SET status = $2 WHERE id = $1`, [ids.sessionId, stoppedStatus]);

        await markQuestionResumeQueued(pool, ids.sessionId, ids.taskId);

        expect(
          (await pool.query<{ status: string }>(`SELECT status FROM agent_sessions WHERE id = $1`, [ids.sessionId]))
            .rows,
        ).toEqual([{ status: "queued" }]);
        expect(
          (
            await pool.query<{ status: string }>(
              `SELECT content->>'status' AS status
                 FROM agent_messages
                WHERE session_id = $1 AND message_type = 'lifecycle'`,
              [ids.sessionId],
            )
          ).rows,
        ).toEqual([{ status: "queued" }]);
      } finally {
        await ids.cleanup();
      }
    });
  }

  test("throws when the resumed question session is missing", async () => {
    const pool = await getTestPool();
    const ids = await seedQuestionSession(pool);
    try {
      await expect(markQuestionResumeQueued(pool, randomUUID(), ids.taskId)).rejects.toThrow(
        "Question resume did not own session",
      );
    } finally {
      await ids.cleanup();
    }
  });

  test("keeps one durable copy when live question and resume events are later appended by the turn", async () => {
    const pool = await getTestPool();
    const ids = await seedQuestionSession(pool);
    const published: AgentEventEnvelope[] = [];
    const pushed: AgentEventEnvelope[] = [];
    const eventRegistry = createAgentExternalEventRegistry();
    const answerRegistry = createAgentQuestionAnswerRegistry();
    let nextSeq = 40;
    const unregister = eventRegistry.register(
      ids.sessionId,
      (input) => {
        const envelope = {
          id: input.id ?? randomUUID(),
          session_id: ids.sessionId,
          seq: ++nextSeq,
          role: input.role,
          message_type: input.type,
          content: input.content,
          parent_id: input.parentId ?? null,
          subagent_id: input.subagentId ?? null,
          created_at: new Date(),
        };
        pushed.push(envelope);
        return envelope;
      },
      (input) => ({
        id: input.id ?? randomUUID(),
        session_id: ids.sessionId,
        seq: ++nextSeq,
        role: input.role,
        message_type: input.type,
        content: input.content,
        parent_id: input.parentId ?? null,
        subagent_id: input.subagentId ?? null,
        created_at: new Date(),
      }),
      (envelopes) => published.push(...envelopes),
    );
    try {
      const question = await createQuestion(
        { ...runtime(pool, []), answerRegistry, eventRegistry },
        {
          sessionId: ids.sessionId,
          taskId: ids.taskId,
          header: "Direction",
          question: "Which direction?",
          options: [{ id: "a", label: "A", description: "Use A" }],
        },
      );
      expect(published.map((event) => event.seq)).toEqual([41, 42]);

      const store = createAgentSessionStore(pool);
      for (const envelope of published) await store.appendMessage(envelope);
      const waiting = answerRegistry.waitForAnswer(ids.sessionId, question.id);
      const resumedRuntime = { ...runtime(pool, []), answerRegistry, eventRegistry };
      const answered = await answer(resumedRuntime, {
        sessionId: ids.sessionId,
        questionId: question.id,
        selectedOptionIds: ["a"],
      });
      await expect(waiting).resolves.toMatchObject({ questionId: question.id });
      expect(answered.liveResolved).toBe(true);
      const running = await emitRunningLifecycle(resumedRuntime, ids.sessionId);
      expect(running.seq).toBe(44);
      expect(pushed.map((event) => [event.seq, event.message_type, event.content.type])).toEqual([
        [43, "agent_answer", "agent_answer"],
        [44, "lifecycle", "lifecycle"],
      ]);
      for (const envelope of pushed) await store.appendMessage(envelope);
      const askedMessageId = question.askedMessageId;
      const waitingMessageId = published[1]?.id;
      const answeredMessageId = answered.envelope?.id;
      if (!askedMessageId || !waitingMessageId || !answeredMessageId) {
        throw new Error("live question and answer envelopes were not published");
      }

      const rows = await pool.query<{ id: string; seq: number }>(
        `SELECT id::text, seq::int FROM agent_messages WHERE session_id = $1 ORDER BY seq`,
        [ids.sessionId],
      );
      expect(rows.rows).toEqual([
        { id: askedMessageId, seq: 41 },
        { id: waitingMessageId, seq: 42 },
        { id: answeredMessageId, seq: 43 },
        { id: running.id, seq: 44 },
      ]);
    } finally {
      unregister();
      await ids.cleanup();
    }
  });

  test("reserves queued resume seq ahead of the live turn's next envelope", async () => {
    const pool = await getTestPool();
    const ids = await seedQuestionSession(pool);
    const published: AgentEventEnvelope[] = [];
    const eventRegistry = createAgentExternalEventRegistry();
    let nextSeq = 40;
    const unregister = eventRegistry.register(
      ids.sessionId,
      (input) => ({
        id: input.id ?? randomUUID(),
        session_id: ids.sessionId,
        seq: ++nextSeq,
        role: input.role,
        message_type: input.type,
        content: input.content,
        parent_id: input.parentId ?? null,
        subagent_id: input.subagentId ?? null,
        created_at: new Date(),
      }),
      (input) => ({
        id: input.id ?? randomUUID(),
        session_id: ids.sessionId,
        seq: ++nextSeq,
        role: input.role,
        message_type: input.type,
        content: input.content,
        parent_id: input.parentId ?? null,
        subagent_id: input.subagentId ?? null,
        created_at: new Date(),
      }),
      (envelopes) => published.push(...envelopes),
    );
    try {
      const question = await createQuestion(
        { ...runtime(pool, []), answerRegistry: createAgentQuestionAnswerRegistry(), eventRegistry },
        {
          sessionId: ids.sessionId,
          taskId: ids.taskId,
          header: "Direction",
          question: "Which direction?",
          options: [{ id: "a", label: "A", description: "Use A" }],
        },
      );
      const store = createAgentSessionStore(pool);
      for (const envelope of published) await store.appendMessage(envelope);
      const answered = await answer(
        { ...runtime(pool, []), answerRegistry: createAgentQuestionAnswerRegistry(), eventRegistry },
        { sessionId: ids.sessionId, questionId: question.id, selectedOptionIds: ["a"] },
      );
      if (!answered.envelope) throw new Error("answer envelope was not persisted");
      const queued = await markQuestionResumeQueued(pool, ids.sessionId, ids.taskId, {
        ...runtime(pool, []),
        eventRegistry,
      });
      if (!queued) throw new Error("queued lifecycle was not persisted");
      await store.appendMessage(queued);
      const next = eventRegistry.emit(ids.sessionId, {
        role: "assistant",
        type: "message",
        content: { type: "message", role: "assistant", text: "resumed" },
      });
      if (!next) throw new Error("next live envelope was not reserved");
      await store.appendMessage(next);
      const rows = await pool.query<{ seq: number }>(
        `SELECT seq::int FROM agent_messages WHERE session_id = $1 ORDER BY seq`,
        [ids.sessionId],
      );
      expect(rows.rows.map((row) => row.seq)).toEqual([41, 42, 43, 44, 45]);
    } finally {
      unregister();
      await ids.cleanup();
    }
  });

  // JSONB stores object keys in its own order (shorter keys first), so an answer recording its
  // paying team reads back as {provider, payerTeamId, studioMediaPolicy}. Replay must still
  // recognise the stored answer as the one it is retrying.
  test("a retried answer that recorded its paying team still wakes the waiting turn after a JSONB round-trip", async () => {
    const pool = await getTestPool();
    const ids = await seedQuestionSession(pool);
    try {
      const rt = runtime(pool, []);
      const question = await createQuestion(rt, {
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        header: "Stack",
        question: "Which stack?",
        options: [{ id: "a", label: "A", description: "A" }],
      });
      const input = {
        sessionId: ids.sessionId,
        questionId: question.id,
        selectedOptionIds: ["a"],
        studioMediaPolicy: { kind: "standard" as const },
        provider: "claude" as const,
        payerTeamId: ids.teamId,
      };
      // The first answer is stored, but its response is lost before the live turn hears it.
      await answer(rt, { ...input, resolveLiveAnswer: false });
      const waiting = rt.answerRegistry.waitForAnswer(ids.sessionId, question.id);
      const retried = await answer(rt, input);

      expect({ liveResolved: retried.liveResolved, effectOwner: retried.effectOwner }).toEqual({
        liveResolved: true,
        effectOwner: true,
      });
      await expect(waiting).resolves.toMatchObject({ questionId: question.id });
    } finally {
      await ids.cleanup();
    }
  });

  test("an answer stored before its question row linked it is repaired, not written twice", async () => {
    const pool = await getTestPool();
    const ids = await seedQuestionSession(pool);
    try {
      const rt = runtime(pool, []);
      const question = await createQuestion(rt, {
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        header: "Stack",
        question: "Which stack?",
        options: [{ id: "a", label: "A", description: "A" }],
      });
      const input = {
        sessionId: ids.sessionId,
        questionId: question.id,
        selectedOptionIds: ["a"],
        studioMediaPolicy: { kind: "standard" as const },
        provider: "claude" as const,
        payerTeamId: ids.teamId,
        resolveLiveAnswer: false,
      };
      await answer(rt, input);
      // The answer row landed, the link to it did not.
      await pool.query("UPDATE pending_agent_questions SET answered_message_id = NULL WHERE id = $1", [question.id]);

      await answer(rt, input);
      const stored = await pool.query<{ id: string }>(
        "SELECT id FROM agent_messages WHERE session_id = $1 AND message_type = 'agent_answer'",
        [ids.sessionId],
      );
      expect(stored.rows).toHaveLength(1);
      const linked = await pool.query<{ answered_message_id: string | null }>(
        "SELECT answered_message_id FROM pending_agent_questions WHERE id = $1",
        [question.id],
      );
      expect(linked.rows[0]?.answered_message_id).toBe(stored.rows[0]?.id ?? "missing");
    } finally {
      await ids.cleanup();
    }
  });

  test("a budget card a newer user turn made stale is no longer answerable, so the next pause asks again (#2988)", async () => {
    // A chat paused on a budget card at a tier its model no longer runs is
    // stopped, and the person sends a new message at a tier it does run. That
    // turn reaches the budget pause too; reusing the stale card would park the
    // chat on a question whose answer is refused, so it must not be offered.
    const pool = await getTestPool();
    const ids = await seedQuestionSession(pool);
    const published: AgentEventEnvelope[] = [];
    const questionRuntime = runtime(pool, published);
    const snapshot: BudgetPauseSnapshot = { completed: ["Drafted the page"], pending: [], files: [] };
    try {
      const stale = await createQuestion(questionRuntime, {
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        ...buildBudgetDecisionQuestion(snapshot),
      });
      expect((await listAnswerablePending(pool, ids.sessionId)).map((question) => question.id)).toEqual([stale.id]);

      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, (SELECT COALESCE(MAX(seq), 0) + 1 FROM agent_messages WHERE session_id = $2), 'user', 'message', $3)`,
        [randomUUID(), ids.sessionId, { type: "message", role: "user", text: "Carry on at Low" }],
      );

      expect((await listPending(pool, ids.sessionId)).map((question) => question.id)).toEqual([stale.id]);
      expect(await listAnswerablePending(pool, ids.sessionId)).toEqual([]);
      await expect(
        answer(questionRuntime, {
          sessionId: ids.sessionId,
          questionId: stale.id,
          selectedOptionIds: [SESSION_BUDGET_CONTINUE_OPTION_ID],
        }),
      ).rejects.toThrow("no longer current");

      const fresh = await createQuestion(questionRuntime, {
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        ...buildBudgetDecisionQuestion(snapshot),
      });
      expect((await listAnswerablePending(pool, ids.sessionId)).map((question) => question.id)).toEqual([fresh.id]);
    } finally {
      await ids.cleanup();
    }
  });
});
