import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import {
  admitSandboxProviderRequest,
  claimSandboxTurnRecovery,
  persistSandboxServerFollowUpAdmissionEvidence,
  sandboxProviderCheckoutGeneration,
} from "../sandbox-turn-provider-admission.ts";

const DB_AVAILABLE = await isDbReachable();

async function seedTurn(
  pool: PgPool,
  messageType: "message" | "agent_answer" | "agent_question" = "message",
): Promise<{ sessionId: string; turnId: string }> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const turnId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'sandbox recovery race', $2)`, [
    teamId,
    `sandbox-recovery-${teamId}`,
  ]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
    userId,
    `sandbox-recovery-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'recovery race', $2, $3)`, [
    taskId,
    teamId,
    userId,
  ]);
  await pool.query(`INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'claude', $3)`, [
    sessionId,
    taskId,
    `/tmp/${taskId}`,
  ]);
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
     VALUES ($1, $2, 1, 'user', $3::text, jsonb_build_object('type', $3::text, 'role', 'user', 'text', 'recover'))`,
    [turnId, sessionId, messageType],
  );
  if (messageType !== "agent_question") {
    // Checkout is always a valid turn's first durable touch; it seeds the
    // admission ledger row that the admit/claim serialization below contends on.
    await expect(sandboxProviderCheckoutGeneration(pool, { sessionId, turnId })).resolves.toEqual({
      recoveryGeneration: 0,
      recoveryOwner: null,
    });
  }
  return { sessionId, turnId };
}

describe.skipIf(!DB_AVAILABLE)("sandbox provider admission and recovery claim serialization", () => {
  test("admits durable user answers used by server-owned question resumes", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool, "agent_answer");

    await expect(sandboxProviderCheckoutGeneration(pool, turn)).resolves.toEqual({
      recoveryGeneration: 0,
      recoveryOwner: null,
    });
    await expect(
      admitSandboxProviderRequest(pool, { ...turn, recoveryGeneration: 0, recoveryOwner: null }),
    ).resolves.toBe(true);
  });

  test("rejects non-user-turn message types from sandbox provider admission", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool, "agent_question");

    await expect(sandboxProviderCheckoutGeneration(pool, turn)).rejects.toThrow(
      "Sandbox provider checkout evidence is unavailable",
    );
  });

  test("admits only server-persisted internal repair continuations", async () => {
    const pool = await getTestPool();
    const source = await seedTurn(pool);
    const repairTurnId = randomUUID();

    await persistSandboxServerFollowUpAdmissionEvidence(pool, {
      sessionId: source.sessionId,
      turnId: repairTurnId,
      parentTurnId: source.turnId,
      followUpKind: "landing_quality_repair",
    });
    // The follow-up row is chat activity: its time reaches the session and the
    // chat's stored Recents activity.
    const activity = await pool.query<{ created_at: Date; last_message_at: Date; last_activity_at: Date }>(
      `SELECT am.created_at, s.last_message_at, t.last_activity_at
         FROM agent_messages am
         JOIN agent_sessions s ON s.id = am.session_id
         JOIN tasks t ON t.id = s.task_id
        WHERE am.id = $1`,
      [repairTurnId],
    );
    expect(activity.rows[0]?.last_message_at.getTime()).toBe(activity.rows[0]?.created_at.getTime());
    expect(activity.rows[0]?.last_activity_at.getTime()).toBe(Math.floor(activity.rows[0]!.created_at.getTime()));

    await expect(
      sandboxProviderCheckoutGeneration(pool, {
        sessionId: source.sessionId,
        turnId: repairTurnId,
      }),
    ).resolves.toEqual({
      recoveryGeneration: 0,
      recoveryOwner: null,
    });

    const forgedTurnId = randomUUID();
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
       SELECT $1, $2, COALESCE(MAX(seq), 0) + 1, 'system', 'message',
              jsonb_build_object(
                'type', 'message',
                'role', 'user',
                'text', 'repair',
                'internal_kind', 'sandbox_server_follow_up',
                'parent_turn_id', $3::text,
                'follow_up_kind', 'landing_quality_repair'
              )
         FROM agent_messages
        WHERE session_id = $2`,
      [forgedTurnId, source.sessionId, source.turnId],
    );
    await expect(
      sandboxProviderCheckoutGeneration(pool, {
        sessionId: source.sessionId,
        turnId: forgedTurnId,
      }),
    ).rejects.toThrow("Sandbox provider checkout evidence is unavailable");
  });

  test("provider admission wins its row lock and recovery fails closed", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    const admitting = await pool.connect();
    try {
      await admitting.query("BEGIN");
      await expect(
        admitSandboxProviderRequest(admitting as unknown as PgPool, {
          ...turn,
          recoveryGeneration: 0,
          recoveryOwner: null,
        }),
      ).resolves.toBe(true);

      let recoverySettled = false;
      const recovery = claimSandboxTurnRecovery(pool, turn).finally(() => {
        recoverySettled = true;
      });
      await Bun.sleep(50);
      expect(recoverySettled).toBe(false);
      await admitting.query("COMMIT");
      await expect(recovery).resolves.toEqual({ state: "provider_admitted" });
    } finally {
      await admitting.query("ROLLBACK").catch(() => undefined);
      admitting.release();
    }
  });

  test("recovery claim wins its row lock and the broker denies upstream admission", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    const recovering = await pool.connect();
    try {
      await recovering.query("BEGIN");
      await expect(claimSandboxTurnRecovery(recovering as unknown as PgPool, turn)).resolves.toMatchObject({
        state: "claimed",
      });

      let admissionSettled = false;
      const admission = admitSandboxProviderRequest(pool, {
        ...turn,
        recoveryGeneration: 0,
        recoveryOwner: null,
      }).finally(() => {
        admissionSettled = true;
      });
      await Bun.sleep(50);
      expect(admissionSettled).toBe(false);
      await recovering.query("COMMIT");
      await expect(admission).resolves.toBe(false);
      const takeover = await sandboxProviderCheckoutGeneration(pool, turn);
      expect(takeover).toMatchObject({ recoveryGeneration: 1 });
      if (takeover === "provider_admitted") throw new Error("recovery takeover failed");
      await expect(
        admitSandboxProviderRequest(pool, {
          ...turn,
          recoveryGeneration: 1,
          recoveryOwner: takeover.recoveryOwner,
        }),
      ).resolves.toBe(true);
      await expect(sandboxProviderCheckoutGeneration(pool, turn)).resolves.toBe("provider_admitted");
      await expect(
        admitSandboxProviderRequest(pool, { ...turn, recoveryGeneration: 0, recoveryOwner: null }),
      ).resolves.toBe(false);
    } finally {
      await recovering.query("ROLLBACK").catch(() => undefined);
      recovering.release();
    }
  });

  test("redelivery rotates the recovery owner and denies the surviving prior worker", async () => {
    const pool = await getTestPool();
    const turn = await seedTurn(pool);
    const claim = await claimSandboxTurnRecovery(pool, turn);
    expect(claim).toMatchObject({ state: "claimed" });
    if (claim.state !== "claimed") throw new Error("recovery claim failed");

    const takeover = await sandboxProviderCheckoutGeneration(pool, turn);
    expect(takeover).toMatchObject({ recoveryGeneration: 1 });
    if (takeover === "provider_admitted" || takeover.recoveryGeneration !== 1) {
      throw new Error("recovery takeover failed");
    }
    expect(takeover.recoveryOwner).not.toBe(claim.recoveryOwner);
    await expect(
      admitSandboxProviderRequest(pool, {
        ...turn,
        recoveryGeneration: 1,
        recoveryOwner: claim.recoveryOwner,
      }),
    ).resolves.toBe(false);
    await expect(
      admitSandboxProviderRequest(pool, {
        ...turn,
        recoveryGeneration: 1,
        recoveryOwner: takeover.recoveryOwner,
      }),
    ).resolves.toBe(true);
    await expect(
      admitSandboxProviderRequest(pool, {
        ...turn,
        recoveryGeneration: 1,
        recoveryOwner: takeover.recoveryOwner,
      }),
    ).resolves.toBe(true);
  });
});
