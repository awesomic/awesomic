import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, withTx } from "@/__tests__/setup.ts";
import { buildBudgetDecisionQuestion, SESSION_BUDGET_CONTINUE_OPTION_ID } from "@/agent/budget-question.ts";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import { createAgentQuestionAnswerRegistry, createQuestion } from "@/agent/questions.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { AgentMessageQueue } from "@/api/routes/agent-message.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  createDurableSessionBudgetGuard,
  createPostgresSessionBudgetSource,
  SESSION_BUDGET_PROVIDER_OPTION,
} from "@/queue/session-cost-guard.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import { createAgentQuestionHandler } from "../agent-question.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("agent question route (real postgres)", () => {
  test("answers the live UI budget shape through the real store and atomic guard", async () => {
    await withTx(await getTestPool(), async (client) => {
      const teamId = randomUUID();
      const userId = randomUUID();
      const taskId = randomUUID();
      const sessionId = randomUUID();
      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'budget route', $2)`, [
        teamId,
        `budget-route-${teamId}`,
      ]);
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id)
         VALUES ($1, $2, 'x', 'budget route', $3)`,
        [userId, `budget-route-${userId}@test.local`, teamId],
      );
      await client.query(`INSERT INTO tasks (id, team_id, created_by, title) VALUES ($1, $2, $3, 'budget route')`, [
        taskId,
        teamId,
        userId,
      ]);
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, status, cwd_path, provider_options)
         VALUES ($1, $2, 'claude', 'running', '/tmp/budget-route', $3::jsonb)`,
        [sessionId, taskId, JSON.stringify({ [SESSION_BUDGET_PROVIDER_OPTION]: 0.000001 })],
      );

      const pool = { query: client.query.bind(client) } as unknown as PgPool;
      const store = createAgentSessionStore(pool);
      const published: AgentEventEnvelope[] = [];
      const runtime = {
        pool,
        store,
        bus: { publish: (event: AgentEventEnvelope) => published.push(event) } as unknown as ChatEventBus,
        answerRegistry: createAgentQuestionAnswerRegistry(),
        publicAppUrl: "https://studio.test",
      };
      const question = await createQuestion(runtime, {
        sessionId,
        taskId,
        ...buildBudgetDecisionQuestion({ completed: [], pending: [], files: [] }),
      });
      const jobs: Parameters<AgentMessageQueue["enqueueAgentTurn"]>[0][] = [];
      const handler = createAgentQuestionHandler(
        pool,
        store,
        runtime,
        { enqueueAgentTurn: async (input) => void jobs.push(input) },
        createDurableSessionBudgetGuard(createPostgresSessionBudgetSource(pool), {
          defaultBudgetUsd: 0.000001,
          stepUsd: 0.000001,
        }),
        { checkQuota: async () => allowedQuota() },
      );
      const ctx: AuthContext = {
        userId,
        email: `budget-route-${userId}@test.local`,
        name: "Budget route",
        userRole: "user",
        sessionToken: "synthetic",
        teamId,
        teamName: "Budget route",
        teamRole: "member",
      };

      const answerRequest = (idempotencyKey: string) =>
        new Request("http://test", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
          body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_CONTINUE_OPTION_ID], freeText: null }),
        });
      const responses = await Promise.all([
        handler.answer(answerRequest("continue-a"), sessionId, question.id, ctx),
        handler.answer(answerRequest("continue-b"), sessionId, question.id, ctx),
      ]);

      expect(responses.map((response) => response.status)).toEqual([200, 200]);
      expect(jobs).toHaveLength(1);
      expect(await store.getById(sessionId)).toMatchObject({ status: "queued" });
      await store.finalizeWithTask?.(sessionId, taskId, "running", { onlyIfInFlight: true });
      expect(await store.getById(sessionId)).toMatchObject({ status: "running" });
      const durable = await store.loadMessages(sessionId);
      expect(durable.filter((message) => message.message_type === "agent_answer")).toHaveLength(1);
      expect(published.filter((message) => message.message_type === "agent_answer")).toHaveLength(1);
    });
  });
});

describe.skipIf(!DB_AVAILABLE)("an answer stored before its question row linked it", () => {
  test("is repaired with the paying team it recorded, whatever the requester pays with now", async () => {
    await withTx(await getTestPool(), async (client) => {
      const teamId = randomUUID();
      const otherTeamId = randomUUID();
      const userId = randomUUID();
      const taskId = randomUUID();
      const sessionId = randomUUID();
      for (const id of [teamId, otherTeamId]) {
        await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'answer repair', $2)`, [
          id,
          `answer-repair-${id}`,
        ]);
      }
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'answer repair', $3)`,
        [userId, `answer-repair-${userId}@test.local`, teamId],
      );
      await client.query(`INSERT INTO tasks (id, team_id, created_by, title) VALUES ($1, $2, $3, 'answer repair')`, [
        taskId,
        teamId,
        userId,
      ]);
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, status, cwd_path, provider_options)
         VALUES ($1, $2, 'claude', 'running', '/tmp/answer-repair', $3::jsonb)`,
        [sessionId, taskId, JSON.stringify({ [SESSION_BUDGET_PROVIDER_OPTION]: 0.000001 })],
      );
      const pool = { query: client.query.bind(client) } as unknown as PgPool;
      const store = createAgentSessionStore(pool);
      const runtime = {
        pool,
        store,
        bus: { publish() {} } as unknown as ChatEventBus,
        answerRegistry: createAgentQuestionAnswerRegistry(),
        publicAppUrl: "https://studio.test",
      };
      const question = await createQuestion(runtime, {
        sessionId,
        taskId,
        ...buildBudgetDecisionQuestion({ completed: [], pending: [], files: [] }),
      });
      const handler = createAgentQuestionHandler(
        pool,
        store,
        runtime,
        { enqueueAgentTurn: async () => {} },
        createDurableSessionBudgetGuard(createPostgresSessionBudgetSource(pool), {
          defaultBudgetUsd: 0.000001,
          stepUsd: 0.000001,
        }),
        { checkQuota: async () => allowedQuota() },
      );
      const ctx: AuthContext = {
        userId,
        email: `answer-repair-${userId}@test.local`,
        name: "Answer repair",
        userRole: "user",
        sessionToken: "synthetic",
        teamId,
        teamName: "Answer repair",
        teamRole: "member",
      };
      const send = () =>
        handler.answer(
          new Request("http://test", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_CONTINUE_OPTION_ID], freeText: null }),
          }),
          sessionId,
          question.id,
          ctx,
        );
      expect((await send()).status).toBe(200);
      // The answer was admitted against another team than the one this requester pays with now
      // (an admin repairing it, or a membership that changed), and its link to the question was lost.
      const answered = await client.query<{ id: string }>(
        `UPDATE agent_messages
            SET content = jsonb_set(content, '{executionContext,payerTeamId}', to_jsonb($2::text))
          WHERE session_id = $1 AND message_type = 'agent_answer'
        RETURNING id`,
        [sessionId, otherTeamId],
      );
      await client.query("UPDATE pending_agent_questions SET answered_message_id = NULL WHERE id = $1", [question.id]);

      expect((await send()).status).toBe(200);
      const answers = (await store.loadMessages(sessionId)).filter((m) => m.message_type === "agent_answer");
      expect(answers).toHaveLength(1);
      expect(answers[0]?.content).toMatchObject({ executionContext: { payerTeamId: otherTeamId } });
      const linked = await client.query<{ answered_message_id: string | null }>(
        "SELECT answered_message_id FROM pending_agent_questions WHERE id = $1",
        [question.id],
      );
      expect(linked.rows[0]?.answered_message_id).toBe(answered.rows[0]?.id ?? "missing");
    });
  });
});

function allowedQuota() {
  return {
    allowed: true as const,
    used: 0,
    limit: 10,
    effectiveLimit: 10,
    creditBalance: 10,
    plan: "team" as const,
    teamUsed: 0,
    userCap: null,
    unlimitedBudget: false,
    remainingUsd: 10,
  };
}
