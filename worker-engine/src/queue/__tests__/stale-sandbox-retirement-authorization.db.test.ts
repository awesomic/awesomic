import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { buildWorkspaceSettlementReceipt } from "@/agent/workspace-settlement-receipt.ts";
import { serializeWorkspaceSettlementReceipt } from "@/agent/workspace-settlement-receipt-codec.ts";
import { chatSandboxName } from "@/sandbox/chat-sandbox-name.ts";
import {
  authorizeStaleSandboxRetirement,
  readStaleSandboxRetirementProof,
} from "../stale-sandbox-retirement-authorization.ts";

const DB_AVAILABLE = await isDbReachable();
const ADMITTED_AT = new Date("2026-08-31T12:00:00.000Z");
const LATER_ADMITTED_AT = new Date("2026-08-31T12:00:01.000Z");

const completeReceipt = buildWorkspaceSettlementReceipt({
  pull: {
    status: "completed",
    manifestComplete: true,
    truncation: null,
    changedPaths: ["index.html"],
    deletedPaths: [],
    skipped: [],
  },
  projectFiles: {
    status: "completed",
    mode: "successful",
    manifest: [{ path: "index.html", deleted: false, kind: "file" }],
    syncedPaths: ["index.html"],
    updatedPaths: ["index.html"],
    deletedPaths: [],
    skipped: [],
  },
  publications: { status: "completed", artifacts: [], failures: [] },
});

const withAppRuntimeLock = async <T>(operation: () => Promise<T>): Promise<T> => operation();

interface RetirementScenario {
  taskId: string;
  previousSessionId: string;
  previousTurnId: string;
  sessionId: string;
  turnId: string;
}

async function insertSession(pool: PgPool, taskId: string, status: "idle" | "archived"): Promise<string> {
  const sessionId = randomUUID();
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
     VALUES ($1, $2, 'cursor', $3, $4)`,
    [sessionId, taskId, `/tmp/${taskId}`, status],
  );
  return sessionId;
}

async function insertTurn(pool: PgPool, sessionId: string, seq: number): Promise<string> {
  const turnId = randomUUID();
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
     VALUES ($1, $2, $3, 'user', 'message', jsonb_build_object('type', 'message', 'role', 'user', 'text', 'continue'))`,
    [turnId, sessionId, seq],
  );
  return turnId;
}

async function insertAdmission(
  pool: PgPool,
  input: { sessionId: string; turnId: string; admittedAt: Date | null },
): Promise<void> {
  await pool.query(
    `INSERT INTO sandbox_turn_admissions (session_id, turn_id, admitted_at)
     VALUES ($1, $2, $3)`,
    [input.sessionId, input.turnId, input.admittedAt],
  );
}

async function insertSettlement(
  pool: PgPool,
  input: {
    sessionId: string;
    turnId: string;
    state: "settlement_pending" | "settled";
    receipt: string | null;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO agent_turn_settlements (session_id, turn_id, state, reply_message_id, receipt)
     VALUES ($1, $2, $3, $2, $4::jsonb)`,
    [input.sessionId, input.turnId, input.state, input.receipt],
  );
}

async function seedScenario(pool: PgPool, options: { crossSession?: boolean } = {}): Promise<RetirementScenario> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'stale sandbox retirement', $2)`, [
    teamId,
    `stale-retirement-${teamId}`,
  ]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
    userId,
    `stale-retirement-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(
    `INSERT INTO tasks (id, title, team_id, created_by, sandbox_name)
     VALUES ($1, 'stale sandbox retirement', $2, $3, $4)`,
    [taskId, teamId, userId, chatSandboxName(taskId)],
  );

  const previousSessionId = await insertSession(pool, taskId, options.crossSession ? "archived" : "idle");
  const sessionId = options.crossSession ? await insertSession(pool, taskId, "idle") : previousSessionId;
  const previousTurnId = await insertTurn(pool, previousSessionId, 1);
  const turnId = await insertTurn(pool, sessionId, options.crossSession ? 1 : 100);
  await insertAdmission(pool, {
    sessionId: previousSessionId,
    turnId: previousTurnId,
    admittedAt: ADMITTED_AT,
  });
  await insertAdmission(pool, { sessionId, turnId, admittedAt: null });
  await insertSettlement(pool, {
    sessionId: previousSessionId,
    turnId: previousTurnId,
    state: "settled",
    receipt: serializeWorkspaceSettlementReceipt(completeReceipt),
  });
  return { taskId, previousSessionId, previousTurnId, sessionId, turnId };
}

function authorize(pool: PgPool, scenario: RetirementScenario, runtimeTaskLockHeld = true) {
  return authorizeStaleSandboxRetirement({
    pool,
    taskId: scenario.taskId,
    sessionId: scenario.sessionId,
    turnId: scenario.turnId,
    runtimeTaskLockHeld,
    withAppRuntimeLock,
  });
}

describe.skipIf(!DB_AVAILABLE)("stale sandbox retirement authorization", () => {
  test("exposes only the closed durable facts consumed by the authorizer", async () => {
    const pool = await getTestPool();
    const scenario = await seedScenario(pool);

    await expect(readStaleSandboxRetirementProof({ pool, ...scenario })).resolves.toEqual({
      taskOwnsName: true,
      currentTurnUnadmitted: true,
      pendingSettlementAbsent: true,
      latestAdmissionCount: 1,
      settlementState: "settled",
      settlementStage: "complete",
    });
  });

  test("authorizes a provider-free current turn from the latest complete settlement across task sessions", async () => {
    const pool = await getTestPool();
    const scenario = await seedScenario(pool, { crossSession: true });

    await expect(authorize(pool, scenario)).resolves.toEqual({
      taskId: scenario.taskId,
      sessionId: scenario.sessionId,
      turnId: scenario.turnId,
      sandboxName: chatSandboxName(scenario.taskId),
      canonicalWorkspaceSettled: true,
      providerAdmissionAbsent: true,
      runtimeTaskLockHeld: true,
      withAppRuntimeLock,
    });
  });

  test("a later provider-admitted turn without terminal settlement invalidates an older complete receipt", async () => {
    const pool = await getTestPool();
    const scenario = await seedScenario(pool);
    const laterTurnId = await insertTurn(pool, scenario.sessionId, 2);
    await insertAdmission(pool, {
      sessionId: scenario.sessionId,
      turnId: laterTurnId,
      admittedAt: LATER_ADMITTED_AT,
    });

    await expect(authorize(pool, scenario)).resolves.toBeNull();
  });

  test("equal latest provider-admission timestamps fail closed even when both receipts are complete", async () => {
    const pool = await getTestPool();
    const scenario = await seedScenario(pool);
    const tiedTurnId = await insertTurn(pool, scenario.sessionId, 2);
    await insertAdmission(pool, {
      sessionId: scenario.sessionId,
      turnId: tiedTurnId,
      admittedAt: ADMITTED_AT,
    });
    await insertSettlement(pool, {
      sessionId: scenario.sessionId,
      turnId: tiedTurnId,
      state: "settled",
      receipt: serializeWorkspaceSettlementReceipt(completeReceipt),
    });

    await expect(authorize(pool, scenario)).resolves.toBeNull();
  });

  test("a pending settlement anywhere in the task keeps retirement fail-closed", async () => {
    const pool = await getTestPool();
    const scenario = await seedScenario(pool);
    const pendingTurnId = await insertTurn(pool, scenario.sessionId, 2);
    await insertSettlement(pool, {
      sessionId: scenario.sessionId,
      turnId: pendingTurnId,
      state: "settlement_pending",
      receipt: null,
    });

    await expect(authorize(pool, scenario)).resolves.toBeNull();
  });

  test("the current turn must retain an exact admission row with provider admission absent", async () => {
    const pool = await getTestPool();
    const admitted = await seedScenario(pool);
    await pool.query(`UPDATE sandbox_turn_admissions SET admitted_at = $3 WHERE session_id = $1 AND turn_id = $2`, [
      admitted.sessionId,
      admitted.turnId,
      LATER_ADMITTED_AT,
    ]);
    await expect(authorize(pool, admitted)).resolves.toBeNull();

    const missing = await seedScenario(pool);
    await pool.query(`DELETE FROM sandbox_turn_admissions WHERE session_id = $1 AND turn_id = $2`, [
      missing.sessionId,
      missing.turnId,
    ]);
    await expect(authorize(pool, missing)).resolves.toBeNull();
  });

  test("uses legacy provider-admission evidence only when no ledger row exists", async () => {
    const pool = await getTestPool();
    const scenario = await seedScenario(pool);
    await pool.query(`DELETE FROM sandbox_turn_admissions WHERE session_id = $1 AND turn_id = $2`, [
      scenario.previousSessionId,
      scenario.previousTurnId,
    ]);
    await pool.query(
      `UPDATE agent_messages
          SET sandbox_provider_admitted_at = $3
        WHERE session_id = $1 AND id = $2`,
      [scenario.previousSessionId, scenario.previousTurnId, ADMITTED_AT],
    );

    await expect(authorize(pool, scenario)).resolves.not.toBeNull();
  });

  test("missing task lock, exact sandbox name, or receipt returns null", async () => {
    const pool = await getTestPool();
    const noLock = await seedScenario(pool);
    await expect(authorize(pool, noLock, false)).resolves.toBeNull();

    const wrongName = await seedScenario(pool);
    await pool.query(`UPDATE tasks SET sandbox_name = NULL WHERE id = $1`, [wrongName.taskId]);
    await expect(authorize(pool, wrongName)).resolves.toBeNull();

    const missingReceipt = await seedScenario(pool);
    await pool.query(`UPDATE agent_turn_settlements SET receipt = NULL WHERE session_id = $1 AND turn_id = $2`, [
      missingReceipt.previousSessionId,
      missingReceipt.previousTurnId,
    ]);
    await expect(authorize(pool, missingReceipt)).resolves.toBeNull();
  });

  test("a forged complete stage that fails the typed receipt parser returns null", async () => {
    const pool = await getTestPool();
    const scenario = await seedScenario(pool);
    await pool.query(
      `UPDATE agent_turn_settlements
          SET receipt = '{"version":2,"stage":"complete"}'::jsonb
        WHERE session_id = $1 AND turn_id = $2`,
      [scenario.previousSessionId, scenario.previousTurnId],
    );

    await expect(authorize(pool, scenario)).resolves.toBeNull();
  });
});
