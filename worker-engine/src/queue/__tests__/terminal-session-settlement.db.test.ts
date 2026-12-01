/**
 * A settlement redelivery that finds the turn already settled ends the session with a status and
 * a lifecycle row. Both commit together or neither does: a session left `idle` without its row
 * loses the explanation for good, because every later redelivery sees a settled session and stops.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import { agentSessionStatusToTaskStatus, syncTaskStatusFromSession } from "@/agent/task-status-sync.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import { createAgentWorkerLifecycle, terminalLifecycleMessageKey } from "../agent-worker-lifecycle.ts";
import { settleTurnTerminally, type WorkerTerminalSettlementContext } from "../terminal-session-settlement.ts";

const DB_AVAILABLE = await isDbReachable();
const quietLog = { info() {}, warn() {}, error() {}, debug() {} };

async function seed(pool: PgPool) {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const turnId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'redelivery', $2)`, [
    teamId,
    `redelivery-${teamId}`,
  ]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'owner', $3)`, [
    userId,
    `${userId}@test.local`,
    teamId,
  ]);
  await pool.query(
    `INSERT INTO tasks (id, title, team_id, created_by, status) VALUES ($1, 'redelivery', $2, $3, 'running')`,
    [taskId, teamId, userId],
  );
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, provider_options)
     VALUES ($1, $2, 'cursor', $3, 'running', $4::jsonb)`,
    [sessionId, taskId, `/tmp/${taskId}`, JSON.stringify({ studio_turn_claim_message_id: turnId })],
  );
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, 1, 'user', 'message', '{"type":"message","role":"user","text":"hi"}', now())`,
    [turnId, sessionId],
  );
  const cleanup = async () => {
    await pool.query(`DELETE FROM agent_messages WHERE session_id = $1`, [sessionId]);
    await pool.query(`DELETE FROM agent_sessions WHERE id = $1`, [sessionId]);
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  };
  return { taskId, sessionId, turnId, cleanup };
}

/** The real pool, except that writing a transcript row fails while `armed`. */
function failingTranscriptWrites(pool: PgPool) {
  let armed = true;
  const intercept = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(inner, prop) {
        if (prop === "query") {
          return (sql: unknown, ...rest: unknown[]) =>
            armed && typeof sql === "string" && sql.includes("INSERT INTO agent_messages")
              ? Promise.reject(new Error("simulated lifecycle write failure"))
              : (inner as unknown as { query: (...args: unknown[]) => unknown }).query(sql, ...rest);
        }
        if (prop === "connect") {
          return async () => intercept(await (inner as unknown as PgPool).connect());
        }
        const value = Reflect.get(inner, prop, inner);
        return typeof value === "function" ? value.bind(inner) : value;
      },
    });
  return {
    pool: intercept(pool),
    disarm: () => {
      armed = false;
    },
  };
}

/** Wired the way `createAgentWorker` wires it, over the given pool. */
function workerContext(pool: PgPool, published: AgentEventEnvelope[]): WorkerTerminalSettlementContext {
  const store = createAgentSessionStore(pool);
  const bus = { publish: (envelope: AgentEventEnvelope) => void published.push(envelope) };
  return {
    owner: "worker",
    recordActivation: null,
    store,
    ...createAgentWorkerLifecycle({ store, bus: bus as never, log: quietLog as never }),
    syncTaskStatus: ({ taskId, sessionStatus }) => syncTaskStatusFromSession(pool, taskId, sessionStatus),
    publishEnvelope: bus.publish,
    log: quietLog,
  };
}

async function sessionState(pool: PgPool, ids: { sessionId: string; taskId: string }) {
  const session = await pool.query<{ status: string }>(`SELECT status FROM agent_sessions WHERE id = $1`, [
    ids.sessionId,
  ]);
  const task = await pool.query<{ status: string }>(`SELECT status FROM tasks WHERE id = $1`, [ids.taskId]);
  const lifecycles = await pool.query<{ status: string }>(
    `SELECT content->>'status' AS status FROM agent_messages
      WHERE session_id = $1 AND message_type = 'lifecycle' ORDER BY seq`,
    [ids.sessionId],
  );
  return {
    session: session.rows[0]?.status,
    task: task.rows[0]?.status,
    lifecycles: lifecycles.rows.map((row) => row.status),
  };
}

describe.skipIf(!DB_AVAILABLE)("settlement redelivery terminal settlement", () => {
  async function seedPendingQuestion(pool: PgPool, ids: { sessionId: string; taskId: string }) {
    const askedMessageId = randomUUID();
    const questionId = randomUUID();
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, $3, 'assistant', 'agent_question', $4::jsonb, now())`,
      [askedMessageId, ids.sessionId, 2, JSON.stringify({ type: "agent_question", questionId, status: "pending" })],
    );
    await pool.query(
      `INSERT INTO pending_agent_questions
         (id, session_id, task_id, header, question, options, asked_message_id)
       VALUES ($1, $2, $3, 'Direction', 'Which direction?', '[]'::jsonb, $4)`,
      [questionId, ids.sessionId, ids.taskId, askedMessageId],
    );
    await pool.query(`UPDATE agent_sessions SET status = 'awaiting_user' WHERE id = $1`, [ids.sessionId]);
    return { askedMessageId, questionId };
  }

  function liveTerminalDisposition(
    ids: { sessionId: string; taskId: string; turnId: string },
    status: "interrupted" | "error",
  ) {
    const failed = status === "error";
    return {
      kind: "live_turn" as const,
      activationUserId: null,
      sessionId: ids.sessionId,
      taskId: ids.taskId,
      turnId: ids.turnId,
      status,
      pushOutcome: failed ? ("failed" as const) : null,
      operationalFailure: failed,
      sawPersistedFailureEvent: false,
      failureMessage: failed ? "provider stopped" : null,
      interrupted: status === "interrupted",
      failed,
      needsWork: false,
      budgetStopped: false,
      markTurnOutcomeRecorded: () => undefined,
      markBudgetPauseFinalized: () => undefined,
      requestBudgetDecision: async () => undefined,
    };
  }

  for (const terminalStatus of ["interrupted", "error"] as const) {
    test(`a turn with its own pending question can settle as ${terminalStatus}`, async () => {
      const pool = await getTestPool();
      const ids = await seed(pool);
      try {
        await seedPendingQuestion(pool, ids);
        const published: AgentEventEnvelope[] = [];

        const settled = await settleTurnTerminally(
          workerContext(pool, published),
          liveTerminalDisposition(ids, terminalStatus),
        );

        expect(settled).toMatchObject({
          ackSafe: true,
          ownsTerminalSettlement: true,
          effectiveTerminalStatus: terminalStatus,
        });
        const expectedTaskStatus = agentSessionStatusToTaskStatus(terminalStatus);
        if (!expectedTaskStatus) throw new Error(`${terminalStatus} must project a task status`);
        expect(await sessionState(pool, ids)).toEqual({
          session: terminalStatus,
          task: expectedTaskStatus,
          lifecycles: [terminalStatus],
        });
        expect(published.filter((message) => message.content.type === "lifecycle")).toHaveLength(1);
      } finally {
        await ids.cleanup();
      }
    });
  }

  test("a pending question from an older turn does not admit interrupted settlement", async () => {
    const pool = await getTestPool();
    const ids = await seed(pool);
    try {
      await seedPendingQuestion(pool, ids);
      const newerTurnId = randomUUID();
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
         VALUES ($1, $2, 3, 'user', 'message', $3::jsonb, now())`,
        [newerTurnId, ids.sessionId, JSON.stringify({ type: "message", role: "user", text: "new turn" })],
      );

      const settled = await settleTurnTerminally(workerContext(pool, []), {
        ...liveTerminalDisposition(ids, "interrupted"),
        turnId: newerTurnId,
      });

      expect(settled).toMatchObject({ ackSafe: true, ownsTerminalSettlement: false });
      expect(await sessionState(pool, ids)).toEqual({ session: "awaiting_user", task: "running", lifecycles: [] });
    } finally {
      await ids.cleanup();
    }
  });

  test("a budget-pause question does not use the live-turn settlement exception", async () => {
    const pool = await getTestPool();
    const ids = await seed(pool);
    try {
      await seedPendingQuestion(pool, ids);
      let finalized = false;

      const settled = await settleTurnTerminally(workerContext(pool, []), {
        kind: "budget_pause",
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        turnId: ids.turnId,
        markBudgetPauseFinalized: () => {
          finalized = true;
        },
        requestBudgetDecision: async () => undefined,
      });

      expect(settled).toMatchObject({ ackSafe: true, ownsTerminalSettlement: false });
      expect(finalized).toBe(false);
      expect(await sessionState(pool, ids)).toEqual({ session: "awaiting_user", task: "running", lifecycles: [] });
    } finally {
      await ids.cleanup();
    }
  });

  test("provider unwind keeps an interruption already committed by Stop", async () => {
    const pool = await getTestPool();
    const ids = await seed(pool);
    try {
      await pool.query(`UPDATE agent_sessions SET status = 'interrupted' WHERE id = $1`, [ids.sessionId]);
      await pool.query(`UPDATE tasks SET status = 'review' WHERE id = $1`, [ids.taskId]);

      const settled = await settleTurnTerminally(workerContext(pool, []), liveTerminalDisposition(ids, "interrupted"));

      expect(settled).toMatchObject({ ackSafe: true, ownsTerminalSettlement: true });
      expect(await sessionState(pool, ids)).toEqual({
        session: "interrupted",
        task: "review",
        lifecycles: ["interrupted"],
      });
    } finally {
      await ids.cleanup();
    }
  });

  test("a normal question turn settles as awaiting_user and keeps its closing reply exactly once", async () => {
    const pool = await getTestPool();
    const ids = await seed(pool);
    try {
      const askedMessageId = randomUUID();
      const questionId = randomUUID();
      const closingMessageId = randomUUID();
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
         VALUES ($1, $3, 2, 'assistant', 'agent_question', $4::jsonb, now()),
                ($2, $3, 3, 'assistant', 'message', $5::jsonb, now())`,
        [
          askedMessageId,
          closingMessageId,
          ids.sessionId,
          JSON.stringify({ type: "agent_question", questionId, status: "pending" }),
          JSON.stringify({ type: "message", role: "assistant", text: "I will wait for your answer." }),
        ],
      );
      await pool.query(
        `INSERT INTO pending_agent_questions
           (id, session_id, task_id, header, question, options, asked_message_id)
         VALUES ($1, $2, $3, 'Direction', 'Which direction?', '[]'::jsonb, $4)`,
        [questionId, ids.sessionId, ids.taskId, askedMessageId],
      );
      await pool.query(`UPDATE agent_sessions SET status = 'awaiting_user' WHERE id = $1`, [ids.sessionId]);
      const published: AgentEventEnvelope[] = [];
      const settled = await settleTurnTerminally(workerContext(pool, published), {
        kind: "live_turn",
        activationUserId: null,
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        turnId: ids.turnId,
        status: "idle",
        pushOutcome: "finished",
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
      });

      expect(settled).toMatchObject({ ackSafe: true, ownsTerminalSettlement: true });
      const state = await sessionState(pool, ids);
      const awaitingTaskStatus = agentSessionStatusToTaskStatus("awaiting_user");
      if (!awaitingTaskStatus) throw new Error("awaiting_user must project a task status");
      expect(state).toEqual({
        session: "awaiting_user",
        task: awaitingTaskStatus,
        lifecycles: ["awaiting_user"],
      });
      expect(state.task).not.toBe(agentSessionStatusToTaskStatus("idle"));
      expect(
        (
          await pool.query<{ count: string }>(
            `SELECT COUNT(*)::text AS count FROM agent_messages WHERE id = $1 AND content->>'text' = $2`,
            [closingMessageId, "I will wait for your answer."],
          )
        ).rows,
      ).toEqual([{ count: "1" }]);
      expect(published.map((message) => message.content)).toEqual([
        { type: "lifecycle", status: "awaiting_user", failure_streak: "reset" },
      ]);
    } finally {
      await ids.cleanup();
    }
  });

  test("redelivering an asking turn already awaiting its own pending question settles exactly once", async () => {
    const pool = await getTestPool();
    const ids = await seed(pool);
    try {
      await seedPendingQuestion(pool, ids);
      const published: AgentEventEnvelope[] = [];
      const disposition = {
        kind: "live_turn" as const,
        activationUserId: null,
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        turnId: ids.turnId,
        status: "idle" as const,
        pushOutcome: "finished" as const,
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

      const first = await settleTurnTerminally(workerContext(pool, published), disposition);
      const replay = await settleTurnTerminally(workerContext(pool, published), disposition);

      expect(first).toMatchObject({ ackSafe: true, ownsTerminalSettlement: true });
      expect(replay).toMatchObject({ ackSafe: true, ownsTerminalSettlement: false });
      expect(await sessionState(pool, ids)).toEqual({
        session: "awaiting_user",
        task: "running",
        lifecycles: ["awaiting_user"],
      });
      expect(published.filter((message) => message.content.type === "lifecycle")).toHaveLength(1);
    } finally {
      await ids.cleanup();
    }
  });

  test("an accepted queued answer fences the old question turn's late normal settlement", async () => {
    const pool = await getTestPool();
    const ids = await seed(pool);
    try {
      const askedMessageId = randomUUID();
      const answerMessageId = randomUUID();
      const questionId = randomUUID();
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
         VALUES ($1, $3, 2, 'assistant', 'agent_question', $4::jsonb, now()),
                ($2, $3, 3, 'user', 'agent_answer', $5::jsonb, now())`,
        [
          askedMessageId,
          answerMessageId,
          ids.sessionId,
          JSON.stringify({ type: "agent_question", questionId, status: "pending" }),
          JSON.stringify({
            type: "agent_answer",
            questionId,
            selectedOptionIds: [],
            selectedOptions: [],
            freeText: "A",
            text: "A",
          }),
        ],
      );
      await pool.query(
        `INSERT INTO pending_agent_questions
           (id, session_id, task_id, header, question, options, status, asked_message_id,
            answered_message_id, answered_at, resume_enqueued_at)
         VALUES ($1, $2, $3, 'Direction', 'Which direction?', '[]'::jsonb, 'answered', $4, $5, now(), now())`,
        [questionId, ids.sessionId, ids.taskId, askedMessageId, answerMessageId],
      );
      await pool.query(`UPDATE agent_sessions SET status = 'queued' WHERE id = $1`, [ids.sessionId]);
      const settled = await settleTurnTerminally(workerContext(pool, []), {
        kind: "live_turn",
        activationUserId: null,
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        turnId: ids.turnId,
        status: "idle",
        pushOutcome: "finished",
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
      });

      expect(settled).toMatchObject({ ackSafe: true, ownsTerminalSettlement: false });
      expect(await sessionState(pool, ids)).toEqual({ session: "queued", task: "running", lifecycles: [] });
    } finally {
      await ids.cleanup();
    }
  });

  test("a failed lifecycle write commits neither the status nor the row, and the retry commits both", async () => {
    const pool = await getTestPool();
    const ids = await seed(pool);
    try {
      const faulty = failingTranscriptWrites(pool);
      const published: AgentEventEnvelope[] = [];
      const redelivery = {
        kind: "settlement_redelivery" as const,
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        turnId: ids.turnId,
        state: "settled" as const,
      };

      const failed = await settleTurnTerminally(workerContext(faulty.pool, published), redelivery).catch(
        (error: unknown) => error,
      );
      // The redelivery must not be acknowledged: it either threw or reported an unsaved bundle.
      expect(failed instanceof Error || (failed as { ackSafe: boolean }).ackSafe === false).toBe(true);
      expect(await sessionState(pool, ids)).toEqual({ session: "running", task: "running", lifecycles: [] });
      expect(published).toEqual([]);

      faulty.disarm();
      const retried = await settleTurnTerminally(workerContext(faulty.pool, published), redelivery);
      expect(retried).toMatchObject({ ackSafe: true, ownsTerminalSettlement: true });
      expect(await sessionState(pool, ids)).toEqual({ session: "idle", task: "completed", lifecycles: ["idle"] });
      expect(published.map((envelope) => envelope.content)).toEqual([{ type: "lifecycle", status: "idle" }]);

      const replayed = await settleTurnTerminally(workerContext(pool, published), redelivery);
      expect(replayed).toMatchObject({ ackSafe: true, ownsTerminalSettlement: false });
      expect(await sessionState(pool, ids)).toEqual({ session: "idle", task: "completed", lifecycles: ["idle"] });
      expect(published).toHaveLength(1);
    } finally {
      await ids.cleanup();
    }
  });

  test("a redelivery after the live turn saved its own bundle acknowledges without a second row", async () => {
    const pool = await getTestPool();
    const ids = await seed(pool);
    try {
      const store = createAgentSessionStore(pool);
      // The live turn's lifecycle carries usage the redelivery never knows about.
      const live = await store.settleTerminalBundle?.({
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        turnId: ids.turnId,
        status: "idle",
        messages: [
          {
            idempotencyKey: terminalLifecycleMessageKey("idle"),
            session_id: ids.sessionId,
            role: "system",
            message_type: "lifecycle",
            content: { type: "lifecycle", status: "idle", usage: { inputTokens: 10, outputTokens: 5 } },
            parent_id: null,
            subagent_id: null,
            created_at: new Date(),
          },
        ],
      });
      expect(live?.ownsTerminalSettlement).toBe(true);

      const published: AgentEventEnvelope[] = [];
      const redelivered = await settleTurnTerminally(workerContext(pool, published), {
        kind: "settlement_redelivery",
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        turnId: ids.turnId,
        state: "settled",
      });
      expect(redelivered).toMatchObject({ ackSafe: true, ownsTerminalSettlement: false });
      expect(await sessionState(pool, ids)).toEqual({ session: "idle", task: "completed", lifecycles: ["idle"] });
      expect(published).toEqual([]);
    } finally {
      await ids.cleanup();
    }
  });

  test("a session already ended without its row gets the row from the redelivery, once", async () => {
    const pool = await getTestPool();
    const ids = await seed(pool);
    try {
      // The partial write this fix repairs: the turn's status landed, its lifecycle row did not.
      // The turn's own `running` row says it started, not how it ended.
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
         VALUES ($1, $2, 2, 'system', 'lifecycle', '{"type":"lifecycle","status":"running"}', now())`,
        [randomUUID(), ids.sessionId],
      );
      await pool.query(`UPDATE agent_sessions SET status = 'idle' WHERE id = $1`, [ids.sessionId]);
      await pool.query(`UPDATE tasks SET status = 'completed' WHERE id = $1`, [ids.taskId]);
      const redelivery = {
        kind: "settlement_redelivery" as const,
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        turnId: ids.turnId,
        state: "settled" as const,
      };
      const published: AgentEventEnvelope[] = [];

      const repaired = await settleTurnTerminally(workerContext(pool, published), redelivery);
      expect(repaired).toMatchObject({ ackSafe: true, ownsTerminalSettlement: false });
      expect(await sessionState(pool, ids)).toEqual({
        session: "idle",
        task: "completed",
        lifecycles: ["running", "idle"],
      });
      expect(published.map((envelope) => envelope.content)).toEqual([{ type: "lifecycle", status: "idle" }]);

      const replayed = await settleTurnTerminally(workerContext(pool, published), redelivery);
      expect(replayed).toMatchObject({ ackSafe: true, ownsTerminalSettlement: false });
      expect((await sessionState(pool, ids)).lifecycles).toEqual(["running", "idle"]);
      expect(published).toHaveLength(1);
    } finally {
      await ids.cleanup();
    }
  });

  test("a redelivery for a turn a newer one replaced acknowledges without writing", async () => {
    const pool = await getTestPool();
    const ids = await seed(pool);
    try {
      const newerTurnId = randomUUID();
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
         VALUES ($1, $2, 2, 'user', 'message', '{"type":"message","role":"user","text":"again"}', now())`,
        [newerTurnId, ids.sessionId],
      );
      await pool.query(`UPDATE agent_sessions SET status = 'idle', provider_options = $2::jsonb WHERE id = $1`, [
        ids.sessionId,
        JSON.stringify({ studio_turn_claim_message_id: newerTurnId }),
      ]);
      await pool.query(`UPDATE tasks SET status = 'completed' WHERE id = $1`, [ids.taskId]);
      const published: AgentEventEnvelope[] = [];

      const redelivered = await settleTurnTerminally(workerContext(pool, published), {
        kind: "settlement_redelivery",
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        turnId: ids.turnId,
        state: "settled",
      });
      expect(redelivered).toMatchObject({ ackSafe: true, ownsTerminalSettlement: false });
      expect(await sessionState(pool, ids)).toEqual({ session: "idle", task: "completed", lifecycles: [] });
      expect(published).toEqual([]);
    } finally {
      await ids.cleanup();
    }
  });

  test("a redelivery never writes a row that contradicts how the session actually ended", async () => {
    const pool = await getTestPool();
    const ids = await seed(pool);
    try {
      // Stop ended this turn as interrupted; an `idle` row would tell the chat it finished.
      await pool.query(`UPDATE agent_sessions SET status = 'interrupted' WHERE id = $1`, [ids.sessionId]);
      const published: AgentEventEnvelope[] = [];

      const redelivered = await settleTurnTerminally(workerContext(pool, published), {
        kind: "settlement_redelivery",
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        turnId: ids.turnId,
        state: "settled",
      });
      expect(redelivered).toMatchObject({ ackSafe: true, ownsTerminalSettlement: false });
      expect((await sessionState(pool, ids)).lifecycles).toEqual([]);
      expect(published).toEqual([]);
    } finally {
      await ids.cleanup();
    }
  });
});
