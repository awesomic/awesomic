/**
 * Local reproduction of the two production incidents behind PR #1716, run
 * against a real Postgres with the real migrations and the real migration-196
 * fence trigger:
 *
 * - a fence-refused delete: every `delete_file` was refused by the fence, but the
 *   refusal reached the agent as a bare `PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED`
 *   string, so it fell back to `rm` and reported a deletion that never happened.
 * - a chained repair: a repair chained off another repair could never be admitted,
 *   so the task was marked failed even though the user's own turn succeeded.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { PgPool as RuntimePgPool } from "@/db/pool.ts";
import { persistSandboxServerFollowUpAdmissionEvidence } from "@/queue/sandbox-turn-provider-admission.ts";
import { projectWorkspaceFilesMutationFenceError } from "@/workspace-rollout/workspace-project-rollout-state.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("production incident reproduction", () => {
  let pool: PgPool;
  const teamIds: string[] = [];

  beforeAll(async () => {
    pool = await getTestPool();
  });

  afterAll(async () => {
    if (teamIds.length === 0) return;
    // The fence blocks the cascade into project_files, so drop the rollout rows
    // first; that is exactly the state the trigger keys on.
    await pool.query(
      `DELETE FROM project_workspace_rollout_state
        WHERE project_id IN (SELECT id FROM projects WHERE team_id = ANY($1::uuid[]))`,
      [teamIds],
    );
    await pool.query(`DELETE FROM tasks WHERE team_id = ANY($1::uuid[])`, [teamIds]);
    await pool.query(`DELETE FROM projects WHERE team_id = ANY($1::uuid[])`, [teamIds]);
    await pool.query(`DELETE FROM users WHERE team_id = ANY($1::uuid[])`, [teamIds]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [teamIds]);
  });

  test("fence-refused delete: the fence refuses a delete, and the refusal is now typed", async () => {
    const fixture = await seedProjectTask(pool, teamIds);
    // Seed the file before the project is migrated, mirroring production: these
    // rows predate the rollout. The fence blocks INSERT too, so ordering matters.
    const fileId = randomUUID();
    await pool.query(
      `INSERT INTO project_files (id, project_id, name, kind, uploaded_by, upload_status, storage_path, size_bytes)
       VALUES ($1, $2, 'image (1).png', 'file', $3, 'active', $4, 1195994)`,
      [fileId, fixture.projectId, fixture.userId, `projects/${fixture.projectId}/image (1).png`],
    );
    await insertRolloutState(pool, fixture.projectId, "enabled", "migrated_project");
    await pool.query(`UPDATE projects SET workspace_model_enabled = TRUE WHERE id = $1`, [fixture.projectId]);

    // Exactly what commitProjectFileDelete issues: a direct soft delete with no
    // projection marker. The real trigger rejects it.
    const raw = await pool
      .query(`UPDATE project_files SET deleted_at = NOW() WHERE id = $1 AND project_id = $2`, [
        fileId,
        fixture.projectId,
      ])
      .then(() => null)
      .catch((error: unknown) => error);

    expect(raw).toBeInstanceOf(Error);
    // The production symptom: the whole message is the fence name, with no code
    // the proxy could map, which is why it fell through to a generic 500.
    expect((raw as Error).message).toContain("PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED");

    // The file is still live — this is the CEO's "agent said it deleted files
    // but they still exist" in one assertion.
    const live = await pool.query(`SELECT deleted_at FROM project_files WHERE id = $1`, [fileId]);
    expect(live.rows[0]?.deleted_at).toBeNull();

    // After the fix the proxy turns that raw error into a typed refusal, so the
    // agent receives a 409 with an actionable code instead of an opaque string.
    const translated = projectWorkspaceFilesMutationFenceError(raw);
    expect(translated?.code).toBe("PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE");
    expect(translated?.statusCode).toBe(409);
  });

  test("chained repair: a repair chained off a repair is admitted only against the root user turn", async () => {
    const fixture = await seedProjectTask(pool, teamIds);
    const sessionId = randomUUID();
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, status, cwd_path)
       VALUES ($1, $2, 'cursor', 'running', $3)`,
      [sessionId, fixture.taskId, `/tmp/${fixture.taskId}`],
    );
    const userTurnId = randomUUID();
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
       VALUES ($1, $2, 1, 'user', 'message', $3::jsonb)`,
      [userTurnId, sessionId, JSON.stringify({ type: "message", role: "user", text: "clean up these files" })],
    );

    // Attempt 1 hangs off the real user turn and is admitted.
    const firstRepairId = randomUUID();
    await persistSandboxServerFollowUpAdmissionEvidence(pool as unknown as RuntimePgPool, {
      sessionId,
      turnId: firstRepairId,
      parentTurnId: userTurnId,
      followUpKind: "presentation_repair",
    });
    const firstRow = await pool.query(`SELECT role FROM agent_messages WHERE id = $1`, [firstRepairId]);
    expect(firstRow.rows[0]?.role).toBe("system");

    // The production bug: attempt 2 cited its immediate predecessor, which is
    // that system-owned row, so admission threw and the task was marked failed.
    await expect(
      persistSandboxServerFollowUpAdmissionEvidence(pool as unknown as RuntimePgPool, {
        sessionId,
        turnId: randomUUID(),
        parentTurnId: firstRepairId,
        followUpKind: "presentation_repair",
      }),
    ).rejects.toThrow("Sandbox server follow-up parent evidence is unavailable");

    // After the fix the payload carries the root user turn, so attempt 2 is
    // admitted and the chain continues.
    const secondRepairId = randomUUID();
    await persistSandboxServerFollowUpAdmissionEvidence(pool as unknown as RuntimePgPool, {
      sessionId,
      turnId: secondRepairId,
      parentTurnId: userTurnId,
      followUpKind: "presentation_repair",
    });
    const secondRow = await pool.query(
      `SELECT content->>'parent_turn_id' AS parent_turn_id FROM agent_messages WHERE id = $1`,
      [secondRepairId],
    );
    expect(secondRow.rows[0]?.parent_turn_id).toBe(userTurnId);
  });
});

async function seedProjectTask(pool: PgPool, teamIds: string[]) {
  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  const taskId = randomUUID();
  teamIds.push(teamId);
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'incident-repro', $2)`, [
    teamId,
    `incident-repro-${teamId}`,
  ]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'repro', $3)`, [
    userId,
    `repro-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO projects (id, team_id, name, slug, created_by) VALUES ($1, $2, 'P', $3, $4)`, [
    projectId,
    teamId,
    `p-${projectId}`,
    userId,
  ]);
  await pool.query(`INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'repro', $2, $3, $4)`, [
    taskId,
    teamId,
    userId,
    projectId,
  ]);
  return { projectId, taskId, userId };
}

async function insertRolloutState(pool: PgPool, projectId: string, state: string, origin: string): Promise<void> {
  await pool.query(
    `INSERT INTO project_workspace_rollout_state (project_id, operation_id, state, origin)
     VALUES ($1, $2, $3, $4)`,
    [projectId, randomUUID(), state, origin],
  );
}
