import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { buildWorkspaceBridgeDiagnosis, WORKSPACE_BRIDGE_SECONDARY_ACTION_MAX_COUNT } from "../bridge-diagnosis.ts";
import {
  loadWorkspaceBridgeDiagnosis,
  recordPrimaryWorkspaceBridgeDiagnosis,
  recordWorkspaceBridgeSecondaryAction,
} from "../bridge-diagnosis-store.ts";

const DB_AVAILABLE = await isDbReachable();

const LIMITS = {
  maxFiles: 5000,
  maxBytes: 300 * 1024 * 1024,
  maxFileBytes: 50 * 1024 * 1024,
  enumerationTimeoutMs: 30_000,
};

async function seedSession(pool: PgPool): Promise<{ sessionId: string; taskId: string }> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'bridge diagnosis', $2)`, [
    teamId,
    `bridge-diagnosis-${teamId}`,
  ]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
    userId,
    `bridge-diagnosis-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'bridge diagnosis', $2, $3)`, [
    taskId,
    teamId,
    userId,
  ]);
  await pool.query(`INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'claude', $3)`, [
    sessionId,
    taskId,
    `/tmp/${taskId}`,
  ]);
  return { sessionId, taskId };
}

describe.skipIf(!DB_AVAILABLE)("workspace bridge diagnosis store", () => {
  test("the first primary cause of a turn is the one that survives", async () => {
    const pool = await getTestPool();
    const { sessionId } = await seedSession(pool);
    const turnId = randomUUID();

    const first = await recordPrimaryWorkspaceBridgeDiagnosis(pool, {
      sessionId,
      turnId,
      diagnosis: buildWorkspaceBridgeDiagnosis({
        direction: "pull",
        phase: "sandbox_context_archive",
        reason: "sandbox_selection_incomplete",
        limits: LIMITS,
        selectedFiles: 41,
        failedPaths: 0,
      }),
    });
    expect(first.outcome).toBe("recorded");

    const second = await recordPrimaryWorkspaceBridgeDiagnosis(pool, {
      sessionId,
      turnId,
      diagnosis: buildWorkspaceBridgeDiagnosis({
        direction: "push",
        phase: "host_context_enumeration",
        reason: "host_path_unreadable",
        limits: LIMITS,
      }),
    });
    expect(second.outcome).toBe("preserved_existing");

    const stored = await loadWorkspaceBridgeDiagnosis(pool, { sessionId, turnId });
    expect(stored?.primary).toMatchObject({
      direction: "pull",
      phase: "sandbox_context_archive",
      reason: "sandbox_selection_incomplete",
      selectedFiles: 41,
      failedPaths: 0,
    });
    expect(stored?.supportId).toBe(first.outcome === "recorded" ? first.supportId : "");
  });

  test("a replay refusal is recorded beside the primary cause and never as it", async () => {
    const pool = await getTestPool();
    const { sessionId } = await seedSession(pool);
    const turnId = randomUUID();

    await recordPrimaryWorkspaceBridgeDiagnosis(pool, {
      sessionId,
      turnId,
      diagnosis: buildWorkspaceBridgeDiagnosis({
        direction: "pull",
        phase: "host_context_apply",
        reason: "host_apply_failed",
        limits: LIMITS,
      }),
    });
    await recordWorkspaceBridgeSecondaryAction(pool, { sessionId, turnId, action: "provider_replay_refused" });
    await recordWorkspaceBridgeSecondaryAction(pool, { sessionId, turnId, action: "provider_replay_refused" });

    const stored = await loadWorkspaceBridgeDiagnosis(pool, { sessionId, turnId });
    expect(stored?.primary?.reason).toBe("host_apply_failed");
    expect(stored?.secondary).toEqual({ action: "provider_replay_refused", count: 2 });
  });

  test("a refusal that arrives before any primary cause still leaves room for it", async () => {
    const pool = await getTestPool();
    const { sessionId } = await seedSession(pool);
    const turnId = randomUUID();

    await recordWorkspaceBridgeSecondaryAction(pool, { sessionId, turnId, action: "provider_replay_refused" });
    const early = await loadWorkspaceBridgeDiagnosis(pool, { sessionId, turnId });
    expect(early?.primary).toBeNull();
    expect(early?.secondary?.count).toBe(1);

    const late = await recordPrimaryWorkspaceBridgeDiagnosis(pool, {
      sessionId,
      turnId,
      diagnosis: buildWorkspaceBridgeDiagnosis({
        direction: "push",
        phase: "sandbox_context_write",
        reason: "sandbox_write_failed",
        limits: LIMITS,
        failedPaths: 2,
      }),
    });
    expect(late.outcome).toBe("recorded");

    const stored = await loadWorkspaceBridgeDiagnosis(pool, { sessionId, turnId });
    expect(stored?.primary?.reason).toBe("sandbox_write_failed");
    expect(stored?.secondary).toEqual({ action: "provider_replay_refused", count: 1 });
    // The row's support id is the durable one, minted when the row was created.
    expect(stored?.supportId).toBe(early?.supportId as string);
  });

  test("the secondary counter saturates instead of growing with redeliveries", async () => {
    const pool = await getTestPool();
    const { sessionId } = await seedSession(pool);
    const turnId = randomUUID();
    await recordWorkspaceBridgeSecondaryAction(pool, { sessionId, turnId, action: "provider_replay_refused" });
    await pool.query(
      `UPDATE agent_turn_bridge_diagnoses SET secondary_count = $3 WHERE session_id = $1 AND turn_id = $2`,
      [sessionId, turnId, WORKSPACE_BRIDGE_SECONDARY_ACTION_MAX_COUNT],
    );
    await recordWorkspaceBridgeSecondaryAction(pool, { sessionId, turnId, action: "provider_replay_refused" });
    const stored = await loadWorkspaceBridgeDiagnosis(pool, { sessionId, turnId });
    expect(stored?.secondary?.count).toBe(WORKSPACE_BRIDGE_SECONDARY_ACTION_MAX_COUNT);
  });

  test("two turns of one session stay distinct records", async () => {
    const pool = await getTestPool();
    const { sessionId } = await seedSession(pool);
    const firstTurn = randomUUID();
    const secondTurn = randomUUID();
    const diagnosis = () =>
      buildWorkspaceBridgeDiagnosis({
        direction: "pull",
        phase: "sandbox_context_archive",
        reason: "sandbox_selection_incomplete",
        limits: LIMITS,
      });
    const a = await recordPrimaryWorkspaceBridgeDiagnosis(pool, {
      sessionId,
      turnId: firstTurn,
      diagnosis: diagnosis(),
    });
    const b = await recordPrimaryWorkspaceBridgeDiagnosis(pool, {
      sessionId,
      turnId: secondTurn,
      diagnosis: diagnosis(),
    });
    expect(a.outcome).toBe("recorded");
    expect(b.outcome).toBe("recorded");
    const storedA = await loadWorkspaceBridgeDiagnosis(pool, { sessionId, turnId: firstTurn });
    const storedB = await loadWorkspaceBridgeDiagnosis(pool, { sessionId, turnId: secondTurn });
    expect(storedA?.supportId).not.toBe(storedB?.supportId);
  });

  test("diagnoses are retained with their session and removed with it", async () => {
    const pool = await getTestPool();
    const { sessionId } = await seedSession(pool);
    const turnId = randomUUID();
    await recordPrimaryWorkspaceBridgeDiagnosis(pool, {
      sessionId,
      turnId,
      diagnosis: buildWorkspaceBridgeDiagnosis({
        direction: "push",
        phase: "sandbox_context_write",
        reason: "sandbox_write_failed",
        limits: LIMITS,
      }),
    });
    expect(await loadWorkspaceBridgeDiagnosis(pool, { sessionId, turnId })).not.toBeNull();
    await pool.query(`DELETE FROM agent_sessions WHERE id = $1`, [sessionId]);
    expect(await loadWorkspaceBridgeDiagnosis(pool, { sessionId, turnId })).toBeNull();
  });
});
