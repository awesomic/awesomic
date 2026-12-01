import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, withTx } from "../../__tests__/setup.ts";
import {
  createDurableSessionBudgetGuard,
  createPostgresSessionBudgetSource,
  SESSION_BUDGET_PROVIDER_OPTION,
} from "../session-cost-guard.ts";

const DB_AVAILABLE = await isDbReachable();
const describeDb = DB_AVAILABLE ? describe : describe.skip;

describeDb("durable session budget funding", () => {
  test("atomically elects one question-resume bump, rolls back statement failure, and marks uncapped resumes once", async () => {
    const pool = await getTestPool();
    const teamId = randomUUID();
    const userId = randomUUID();
    const taskId = randomUUID();
    const sessionId = randomUUID();
    const questionId = randomUUID();
    const uncappedQuestionId = randomUUID();
    try {
      await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'budget resume', $2)`, [
        teamId,
        `budget-resume-${teamId}`,
      ]);
      await pool.query(
        `INSERT INTO users (id, email, password_hash, name, team_id)
         VALUES ($1, $2, 'x', 'budget resume', $3)`,
        [userId, `budget-resume-${userId}@test.local`, teamId],
      );
      await pool.query(`INSERT INTO tasks (id, team_id, created_by, title) VALUES ($1, $2, $3, 'budget resume')`, [
        taskId,
        teamId,
        userId,
      ]);
      await pool.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, provider_options)
         VALUES ($1, $2, 'claude', '/tmp/session-budget-resume', $3::jsonb)`,
        [sessionId, taskId, JSON.stringify({ [SESSION_BUDGET_PROVIDER_OPTION]: 10, preserved: true })],
      );
      await pool.query(
        `INSERT INTO pending_agent_questions (id, session_id, task_id, header, question, options, status)
         VALUES
           ($1, $2, $3, 'Budget', 'Continue?', '[]'::jsonb, 'answered'),
           ($4, $2, $3, 'Budget', 'Continue?', '[]'::jsonb, 'answered')`,
        [questionId, sessionId, taskId, uncappedQuestionId],
      );

      const source = createPostgresSessionBudgetSource(pool as never);
      const claims = await Promise.all([
        source.bumpForQuestionResume?.(sessionId, questionId, 10, 10),
        source.bumpForQuestionResume?.(sessionId, questionId, 10, 10),
      ]);
      expect(claims.sort()).toEqual(["already_resumed", "bumped"]);
      const afterClaims = await pool.query<{
        provider_options: Record<string, unknown>;
        resume_enqueued_at: Date | null;
      }>(
        `SELECT sessions.provider_options, questions.resume_enqueued_at
           FROM agent_sessions AS sessions
           JOIN pending_agent_questions AS questions ON questions.session_id = sessions.id
          WHERE questions.id = $1`,
        [questionId],
      );
      expect(afterClaims.rows[0]).toMatchObject({
        provider_options: { [SESSION_BUDGET_PROVIDER_OPTION]: 20, preserved: true },
        resume_enqueued_at: expect.any(Date),
      });

      await expect(
        source.bumpForQuestionResume?.(sessionId, uncappedQuestionId, 10, "not-a-number" as unknown as number),
      ).rejects.toThrow();
      const afterFailure = await pool.query<{
        provider_options: Record<string, unknown>;
        resume_enqueued_at: Date | null;
      }>(
        `SELECT sessions.provider_options, questions.resume_enqueued_at
           FROM agent_sessions AS sessions
           JOIN pending_agent_questions AS questions ON questions.session_id = sessions.id
          WHERE questions.id = $1`,
        [uncappedQuestionId],
      );
      expect(afterFailure.rows[0]).toEqual({
        provider_options: { [SESSION_BUDGET_PROVIDER_OPTION]: 20, preserved: true },
        resume_enqueued_at: null,
      });

      expect(await source.bumpForQuestionResume?.(sessionId, uncappedQuestionId, null, 0)).toBe("bumped");
      const afterUncapped = await pool.query<{
        provider_options: Record<string, unknown>;
        resume_enqueued_at: Date | null;
      }>(
        `SELECT sessions.provider_options, questions.resume_enqueued_at
           FROM agent_sessions AS sessions
           JOIN pending_agent_questions AS questions ON questions.session_id = sessions.id
          WHERE questions.id = $1`,
        [uncappedQuestionId],
      );
      expect(afterUncapped.rows[0]).toEqual({
        provider_options: { [SESSION_BUDGET_PROVIDER_OPTION]: 20, preserved: true },
        resume_enqueued_at: expect.any(Date),
      });
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
      await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
      await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    }
  });

  test("a restart counts Studio-funded child and media rows but not personal root provider cost", async () => {
    await withTx(await getTestPool(), async (client) => {
      const teamId = randomUUID();
      const userId = randomUUID();
      const taskId = randomUUID();
      const sessionId = randomUUID();
      const selectionId = randomUUID();

      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'budget funding', $2)`, [
        teamId,
        `budget-funding-${teamId}`,
      ]);
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id)
         VALUES ($1, $2, 'x', 'budget funding', $3)`,
        [userId, `budget-funding-${userId}@test.local`, teamId],
      );
      await client.query(`INSERT INTO tasks (id, team_id, created_by, title) VALUES ($1, $2, $3, 'budget funding')`, [
        taskId,
        teamId,
        userId,
      ]);
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, provider_options)
         VALUES ($1, $2, 'claude', '/tmp/session-budget-funding', $3::jsonb)`,
        [sessionId, taskId, JSON.stringify({ [SESSION_BUDGET_PROVIDER_OPTION]: 10 })],
      );
      await client.query(
        `INSERT INTO provider_auth_selections (
           id, agent_session_id, message_id, provider, auth_source,
           actor_user_id_snapshot, account_id_snapshot, account_label_snapshot,
           auth_epoch_snapshot, funding_source
         )
         VALUES ($1, $2, $3, 'claude', 'user_subscription',
                 $4, $5, 'Personal root', $6, 'personal_subscription')`,
        [selectionId, sessionId, randomUUID(), userId, randomUUID(), randomUUID()],
      );
      await client.query(
        `INSERT INTO usage_records (
           session_id, type, model, cost_usd, cost_usd_source,
           provider_auth_selection_id, auth_source, funding_source
         )
         VALUES
           ($1, 'token', 'claude-sonnet-5', 12, 'provider', $2, 'user_subscription', 'personal_subscription'),
           ($1, 'token', 'claude-sonnet-5', 2, 'provider', NULL, 'studio', 'studio'),
           ($1, 'image_gen', 'google/gemini-3.1-flash-image', 3, 'provider', NULL, 'studio', 'studio')`,
        [sessionId, selectionId],
      );

      const source = createPostgresSessionBudgetSource({
        query: client.query.bind(client),
      } as never);
      expect(await source.read(sessionId)).toEqual({
        providerOptions: { [SESSION_BUDGET_PROVIDER_OPTION]: 10 },
        spentUsd: "5.000000",
        billedOccurrenceIds: [],
      });

      const afterRestart = createDurableSessionBudgetGuard(source, {
        defaultBudgetUsd: 10,
        stepUsd: 10,
      });
      expect(await afterRestart.getState(sessionId)).toEqual({
        spentUsd: 5,
        budgetUsd: 10,
        remainingUsd: 5,
        paused: false,
      });
    });
  });
});
