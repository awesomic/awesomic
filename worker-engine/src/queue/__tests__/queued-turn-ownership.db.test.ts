import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import { refreshQueuedTurnClaim } from "../queued-turn-ownership.ts";

const DB_AVAILABLE = await isDbReachable();

async function seed(pool: PgPool) {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const messageA = randomUUID();
  const messageB = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'ownership', $2)`, [teamId, `ownership-${teamId}`]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'owner', $3)`, [
    userId,
    `${userId}@test.local`,
    teamId,
  ]);
  await pool.query(
    `INSERT INTO tasks (id, title, team_id, created_by, status) VALUES ($1, 'ownership', $2, $3, 'running')`,
    [taskId, teamId, userId],
  );
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, provider_options)
     VALUES ($1, $2, 'cursor', $3, 'running', $4::jsonb)`,
    [sessionId, taskId, `/tmp/${taskId}`, JSON.stringify({ studio_turn_claim_message_id: messageA })],
  );
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, 1, 'user', 'message', '{"type":"message","role":"user","text":"A"}', now()),
            ($3, $2, 2, 'user', 'message', '{"type":"message","role":"user","text":"B"}', now())`,
    [messageA, sessionId, messageB],
  );
  return { teamId, userId, taskId, sessionId, messageA, messageB };
}

describe.skipIf(!DB_AVAILABLE)("queued turn ownership", () => {
  test("advances A to B only while the prior claim still owns the session", async () => {
    const pool = await getTestPool();
    const ids = await seed(pool);
    try {
      await expect(
        refreshQueuedTurnClaim({ pool, sessionId: ids.sessionId, turnId: ids.messageB, priorClaim: ids.messageA }),
      ).resolves.toBe(true);
      const row = await pool.query<{ provider_options: Record<string, unknown> }>(
        `SELECT provider_options FROM agent_sessions WHERE id = $1`,
        [ids.sessionId],
      );
      expect(row.rows[0]?.provider_options.studio_turn_claim_message_id).toBe(ids.messageB);
      const store = createAgentSessionStore(pool);
      const input = {
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        turnId: ids.messageB,
        status: "error" as const,
        turnOutcome: { failed: true },
        messages: [
          {
            session_id: ids.sessionId,
            idempotencyKey: "terminal-lifecycle:error",
            role: "system" as const,
            message_type: "lifecycle" as const,
            content: { type: "lifecycle" as const, status: "error" as const },
            parent_id: ids.messageB,
            subagent_id: null,
            created_at: new Date(),
          },
        ],
      };
      expect((await store.settleTerminalBundle!(input)).ownsTerminalSettlement).toBe(true);
      expect((await store.settleTerminalBundle!(input)).ownsTerminalSettlement).toBe(false);
      const settled = await pool.query(`SELECT status, turn_count, failure_count FROM agent_sessions WHERE id = $1`, [
        ids.sessionId,
      ]);
      expect(settled.rows).toEqual([{ status: "error", turn_count: 1, failure_count: 1 }]);
      expect((await pool.query(`SELECT status FROM tasks WHERE id = $1`, [ids.taskId])).rows).toEqual([
        { status: "failed" },
      ]);
      expect((await store.loadMessages(ids.sessionId)).filter((m) => m.message_type === "lifecycle")).toHaveLength(1);
      await pool.query(
        `UPDATE agent_sessions SET status = 'running', provider_options = jsonb_set(provider_options, '{studio_turn_claim_message_id}', to_jsonb($2::text), true) WHERE id = $1`,
        [ids.sessionId, "message-c"],
      );
      await expect(
        refreshQueuedTurnClaim({ pool, sessionId: ids.sessionId, turnId: ids.messageB, priorClaim: ids.messageA }),
      ).resolves.toBe(false);
      const raced = await pool.query<{ provider_options: Record<string, unknown> }>(
        `SELECT provider_options FROM agent_sessions WHERE id = $1`,
        [ids.sessionId],
      );
      expect(raced.rows[0]?.provider_options.studio_turn_claim_message_id).toBe("message-c");
      // The follow-up claims before its start flips `running`, so the session may still carry
      // the prior turn's settled status.
      await pool.query(`UPDATE agent_sessions SET status = 'idle' WHERE id = $1`, [ids.sessionId]);
      await expect(
        refreshQueuedTurnClaim({ pool, sessionId: ids.sessionId, turnId: ids.messageB, priorClaim: "message-c" }),
      ).resolves.toBe(true);
      // A turn without a durable user row never becomes the claim.
      await expect(
        refreshQueuedTurnClaim({ pool, sessionId: ids.sessionId, turnId: randomUUID(), priorClaim: ids.messageB }),
      ).resolves.toBe(false);
      const settledClaim = await pool.query<{ status: string; provider_options: Record<string, unknown> }>(
        `SELECT status, provider_options FROM agent_sessions WHERE id = $1`,
        [ids.sessionId],
      );
      expect(settledClaim.rows[0]?.status).toBe("idle");
      expect(settledClaim.rows[0]?.provider_options.studio_turn_claim_message_id).toBe(ids.messageB);
    } finally {
      await pool.query(`DELETE FROM agent_messages WHERE session_id = $1`, [ids.sessionId]);
      await pool.query(`DELETE FROM agent_sessions WHERE id = $1`, [ids.sessionId]);
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [ids.taskId]);
      await pool.query(`DELETE FROM users WHERE id = $1`, [ids.userId]);
      await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.teamId]);
    }
  });
});
