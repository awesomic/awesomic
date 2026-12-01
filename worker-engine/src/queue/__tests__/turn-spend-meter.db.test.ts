import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { RUNTIME_TOKEN_AUDIENCE_LLM_OPENAI } from "@/runtime/runtime-wire.ts";
import { createBrokeredTurnSpendReader } from "../turn-spend-meter.ts";

const DB_AVAILABLE = await isDbReachable();
setDefaultTimeout(30_000);

describe.skipIf(!DB_AVAILABLE)("brokered turn spend (real postgres)", () => {
  let pool: PgPool | undefined;
  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  const taskId = randomUUID();
  const serverId = randomUUID();
  const sessionId = randomUUID();
  const turnId = randomUUID();
  const otherTurnId = randomUUID();

  const db = (): PgPool => {
    if (!pool) throw new Error("test database unavailable");
    return pool;
  };

  async function insertSandboxUsage(input: {
    turnScope: string;
    costUsd: number;
    providerCostUsd?: number;
    reconciled?: boolean;
  }): Promise<string> {
    const attemptId = randomUUID();
    await db().query(
      `INSERT INTO sandbox_llm_usage
         (attempt_id, token_identity, sandbox_name, session_id, turn_scope, provider, model,
          cost_usd, provider_cost_usd, reconciled_at)
       VALUES ($1, 'token', 'sandbox', $2, $3, 'openai', 'gpt-test', $4, $5, $6)`,
      [
        attemptId,
        sessionId,
        input.turnScope,
        input.costUsd,
        input.providerCostUsd ?? null,
        input.reconciled ? new Date() : null,
      ],
    );
    return attemptId;
  }

  /** An attached runtime's row, reached through the turn-scoped `rt_` token that authorized it. */
  async function insertRuntimeUsage(input: { turn: string; costUsd: number; reconciled?: boolean }): Promise<string> {
    const tokenId = randomUUID();
    await db().query(
      `INSERT INTO runtime_tokens (id, token_hash, audience, team_id, server_id, session_id, turn_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW() + interval '1 hour')`,
      [tokenId, `hash-${tokenId}`, RUNTIME_TOKEN_AUDIENCE_LLM_OPENAI, teamId, serverId, sessionId, input.turn],
    );
    const { rows } = await db().query<{ id: string }>(
      `INSERT INTO runtime_llm_usage (token_id, server_id, team_id, session_id, provider, model, cost_usd, reconciled_at)
       VALUES ($1, $2, $3, $4, 'openai', 'gpt-test', $5, $6) RETURNING id`,
      [tokenId, serverId, teamId, sessionId, input.costUsd, input.reconciled ? new Date() : null],
    );
    return rows[0]?.id ?? "";
  }

  beforeAll(async () => {
    pool = await getTestPool();
    await db().query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'spend-meter', $2)`, [
      teamId,
      `spend-meter-${teamId}`,
    ]);
    await db().query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'spend-meter', $3)`,
      [userId, `spend-meter-${userId}@test.local`, teamId],
    );
    await db().query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
       VALUES ($1, $2, 'Spend Meter', $3, 'private', 'edit', $4)`,
      [projectId, teamId, `spend-meter-${projectId}`, userId],
    );
    await db().query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'Spend', $2, $3, $4)`,
      [taskId, teamId, userId, projectId],
    );
    await db().query(
      `INSERT INTO agent_sessions (id, task_id, provider, status, cwd_path) VALUES ($1, $2, 'codex', 'running', $3)`,
      [sessionId, taskId, `/tmp/${taskId}`],
    );
    for (const [seq, id] of [
      [1, turnId],
      [2, otherTurnId],
    ] as const) {
      await db().query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, $3, 'user', 'message', '{"type":"message","role":"user","text":"spend"}'::jsonb)`,
        [id, sessionId, seq],
      );
    }
    await db().query(
      `INSERT INTO runtime_servers
         (id, team_id, project_id, region, provider_size_slug, provider_price_cents, awesomic_price_cents)
       VALUES ($1, $2, $3, 'nyc3', 's-1vcpu-1gb', 600, 720)`,
      [serverId, teamId, projectId],
    );
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query(`DELETE FROM sandbox_llm_usage WHERE session_id = $1`, [sessionId]);
    await pool.query(`DELETE FROM runtime_servers WHERE id = $1`, [serverId]);
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  });

  test("reads this turn's unreconciled rows from both brokers at the larger of estimate and provider cost", async () => {
    const estimated = await insertSandboxUsage({ turnScope: turnId, costUsd: 0.4 });
    const providerPriced = await insertSandboxUsage({ turnScope: turnId, costUsd: 0.1, providerCostUsd: 0.3 });
    await insertSandboxUsage({ turnScope: turnId, costUsd: 5, reconciled: true });
    await insertSandboxUsage({ turnScope: otherTurnId, costUsd: 7 });
    const runtimeRow = await insertRuntimeUsage({ turn: turnId, costUsd: 0.2 });
    await insertRuntimeUsage({ turn: turnId, costUsd: 3, reconciled: true });
    await insertRuntimeUsage({ turn: otherTurnId, costUsd: 9 });

    const rows = await createBrokeredTurnSpendReader(db(), { sessionId, turnId })();

    const byId = (a: { attemptId: string }, b: { attemptId: string }) => a.attemptId.localeCompare(b.attemptId);
    expect([...rows].sort(byId)).toEqual(
      [
        { attemptId: `sbx:${estimated}`, upstream: "openai", costUsd: 0.4 },
        { attemptId: `sbx:${providerPriced}`, upstream: "openai", costUsd: 0.3 },
        { attemptId: `rt:${runtimeRow}`, upstream: "openai", costUsd: 0.2 },
      ].sort(byId),
    );
  });
});
