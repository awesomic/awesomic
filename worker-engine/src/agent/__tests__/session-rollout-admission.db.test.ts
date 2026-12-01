import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { PgPool as RuntimePgPool } from "@/db/pool.ts";
import { claimAgentSessionForTurn } from "../session.ts";
import { resolveProjectWorkspacePath, resolveTaskWorkspacePath } from "../workspace.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("agent session rollout admission", () => {
  let pool: PgPool;
  const teamIds: string[] = [];

  beforeAll(async () => {
    pool = await getTestPool();
  });

  afterAll(async () => {
    if (teamIds.length === 0) return;
    await pool.query(`DELETE FROM projects WHERE team_id = ANY($1::uuid[])`, [teamIds]);
    await pool.query(`DELETE FROM users WHERE team_id = ANY($1::uuid[])`, [teamIds]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [teamIds]);
  });

  test("valid legacy and canonical authority admit while every migration state stays blocked", async () => {
    for (const state of [
      null,
      "enabled",
      "rolled_back",
      "quiescing",
      "quiesced",
      "applying",
      "applied",
      "failed",
    ] as const) {
      const fixture = await seedProjectTask(pool, teamIds);
      if (state) await insertState(pool, fixture.projectId, state);
      if (state === "enabled") {
        await pool.query(`UPDATE projects SET workspace_model_enabled = TRUE WHERE id = $1`, [fixture.projectId]);
      }
      const claim = claimAgentSessionForTurn(runtimePool(pool), {
        turnId: randomUUID(),
        taskId: fixture.taskId,
        provider: "claude",
        cwdPath: `/tmp/${fixture.taskId}`,
      });
      if (state === null || state === "enabled" || state === "rolled_back") {
        expect((await claim).alreadyRunning).toBe(false);
      } else {
        await expect(claim).rejects.toMatchObject({
          code: "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED",
          statusCode: 409,
        });
        const sessions = await pool.query(`SELECT id FROM agent_sessions WHERE task_id = $1`, [fixture.taskId]);
        expect(sessions.rows).toHaveLength(0);
      }
    }
  });

  test("a newly created task in a migrated enabled project persists the canonical project cwd", async () => {
    const fixture = await seedProjectTask(pool, teamIds);
    const artifactsRoot = `/tmp/session-rollout-${randomUUID()}`;
    await insertState(pool, fixture.projectId, "enabled");
    await pool.query(`UPDATE projects SET workspace_model_enabled = TRUE WHERE id = $1`, [fixture.projectId]);

    const claim = await claimAgentSessionForTurn(runtimePool(pool), {
      turnId: randomUUID(),
      taskId: fixture.taskId,
      provider: "claude",
      cwdPath: resolveTaskWorkspacePath(fixture.taskId, artifactsRoot),
      artifactsRoot,
    });

    expect(claim.session.cwd_path).toBe(resolveProjectWorkspacePath(fixture.projectId, artifactsRoot));
    expect(
      (await pool.query<{ cwd_path: string }>(`SELECT cwd_path FROM agent_sessions WHERE id = $1`, [claim.session.id]))
        .rows[0]?.cwd_path,
    ).toBe(resolveProjectWorkspacePath(fixture.projectId, artifactsRoot));
  });

  test("rollout state and project flag disagreement fails before creating a session", async () => {
    for (const mismatch of [
      { state: null, enabled: true },
      { state: "enabled", enabled: false },
      { state: "rolled_back", enabled: true },
    ] as const) {
      const fixture = await seedProjectTask(pool, teamIds);
      if (mismatch.state) await insertState(pool, fixture.projectId, mismatch.state);
      await pool.query(`UPDATE projects SET workspace_model_enabled = $2 WHERE id = $1`, [
        fixture.projectId,
        mismatch.enabled,
      ]);

      await expect(
        claimAgentSessionForTurn(runtimePool(pool), {
          turnId: randomUUID(),
          taskId: fixture.taskId,
          provider: "claude",
          cwdPath: `/tmp/${fixture.taskId}`,
        }),
      ).rejects.toMatchObject({
        code: "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED",
        statusCode: 409,
        message: expect.stringContaining("authority is inconsistent"),
      });
      expect((await pool.query(`SELECT id FROM agent_sessions WHERE task_id = $1`, [fixture.taskId])).rows).toEqual([]);
    }
  });

  test("an enabled project replaces an idle legacy session with a fresh canonical epoch", async () => {
    const fixture = await seedProjectTask(pool, teamIds);
    const artifactsRoot = `/tmp/session-rollout-${randomUUID()}`;
    const legacyCwd = resolveTaskWorkspacePath(fixture.taskId, artifactsRoot);
    const legacySessionId = randomUUID();
    await insertState(pool, fixture.projectId, "enabled");
    await pool.query(`UPDATE projects SET workspace_model_enabled = TRUE WHERE id = $1`, [fixture.projectId]);
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, provider_session_id, cwd_path, status)
       VALUES ($1, $2, 'claude', 'legacy-provider-thread', $3, 'idle')`,
      [legacySessionId, fixture.taskId, legacyCwd],
    );

    const claim = await claimAgentSessionForTurn(runtimePool(pool), {
      turnId: randomUUID(),
      taskId: fixture.taskId,
      provider: "claude",
      cwdPath: legacyCwd,
      artifactsRoot,
    });

    expect(claim.session).toMatchObject({
      cwd_path: resolveProjectWorkspacePath(fixture.projectId, artifactsRoot),
      provider_session_id: null,
      status: "queued",
    });
    expect(claim.session.id).not.toBe(legacySessionId);
    expect(
      (
        await pool.query<{ status: string; cwd_path: string; provider_session_id: string | null }>(
          `SELECT status, cwd_path, provider_session_id FROM agent_sessions WHERE id = $1`,
          [legacySessionId],
        )
      ).rows[0],
    ).toEqual({ status: "archived", cwd_path: legacyCwd, provider_session_id: "legacy-provider-thread" });
  });

  test("an in-flight legacy session for an enabled project fails closed instead of reporting it reusable", async () => {
    const fixture = await seedProjectTask(pool, teamIds);
    const artifactsRoot = `/tmp/session-rollout-${randomUUID()}`;
    await insertState(pool, fixture.projectId, "enabled");
    await pool.query(`UPDATE projects SET workspace_model_enabled = TRUE WHERE id = $1`, [fixture.projectId]);
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
       VALUES ($1, $2, 'claude', $3, 'queued')`,
      [randomUUID(), fixture.taskId, resolveTaskWorkspacePath(fixture.taskId, artifactsRoot)],
    );

    await expect(
      claimAgentSessionForTurn(runtimePool(pool), {
        turnId: randomUUID(),
        taskId: fixture.taskId,
        provider: "claude",
        cwdPath: resolveTaskWorkspacePath(fixture.taskId, artifactsRoot),
        artifactsRoot,
      }),
    ).rejects.toMatchObject({
      code: "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED",
      statusCode: 409,
    });
  });

  test("a quiesce project lock wins before claim and denies it without side effects", async () => {
    const fixture = await seedProjectTask(pool, teamIds);
    const locker = await pool.connect();
    await locker.query("BEGIN");
    await locker.query(`SELECT id FROM projects WHERE id = $1 FOR UPDATE`, [fixture.projectId]);
    let settled = false;
    const claim = claimAgentSessionForTurn(runtimePool(pool), {
      turnId: randomUUID(),
      taskId: fixture.taskId,
      provider: "claude",
      cwdPath: `/tmp/${fixture.taskId}`,
    }).finally(() => {
      settled = true;
    });
    await waitUntilBlocked(() => settled);
    await insertStateWithClient(locker as unknown as SqlClient, fixture.projectId, "quiescing");
    await locker.query("COMMIT");
    locker.release();

    await expect(claim).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED" });
    expect((await pool.query(`SELECT id FROM agent_sessions WHERE task_id = $1`, [fixture.taskId])).rows).toHaveLength(
      0,
    );
  });

  test("a claim committed first is visible as in-flight to the later quiesce transaction", async () => {
    const fixture = await seedProjectTask(pool, teamIds);
    await claimAgentSessionForTurn(runtimePool(pool), {
      turnId: randomUUID(),
      taskId: fixture.taskId,
      provider: "claude",
      cwdPath: `/tmp/${fixture.taskId}`,
    });
    await insertState(pool, fixture.projectId, "quiescing");
    const count = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM agent_sessions s JOIN tasks t ON t.id = s.task_id
        WHERE t.project_id = $1 AND s.status = ANY($2::text[])`,
      [fixture.projectId, ["queued", "running", "awaiting_user", "compacting"]],
    );
    expect(count.rows[0]?.count).toBe("1");
  });

  test("trial admission serializes concurrent claims from different tasks", async () => {
    const fixture = await seedProjectTask(pool, teamIds);
    const secondTaskId = randomUUID();
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
       SELECT $1, 'claim-2', team_id, created_by, project_id FROM tasks WHERE id = $2`,
      [secondTaskId, fixture.taskId],
    );
    await pool.query(
      `INSERT INTO user_agent_trials (user_id, identity_key, started_at, ends_at, daily_allowance_cents)
       VALUES ($1::uuid, $2, now(), now() + interval '7 days', 271)`,
      [fixture.userId, `claim-trial-${fixture.userId}`],
    );
    const claim = (taskId: string) =>
      claimAgentSessionForTurn(runtimePool(pool), {
        taskId,
        provider: "claude",
        cwdPath: `/tmp/${taskId}`,
        turnId: randomUUID(),
        trialAdmissionUserId: fixture.userId,
      });
    const results = await Promise.allSettled([claim(fixture.taskId), claim(secondTaskId)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.status === "rejected" && rejected.reason).toMatchObject({ statusCode: 409 });
  });

  test("a Talent brief is neither refused by nor counted against the trial's one chat", async () => {
    const fixture = await seedProjectTask(pool, teamIds);
    const briefTaskId = randomUUID();
    const laterTaskId = randomUUID();
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
       SELECT unnest($1::uuid[]), 'claim-more', team_id, created_by, project_id FROM tasks WHERE id = $2`,
      [[briefTaskId, laterTaskId], fixture.taskId],
    );
    await pool.query(`UPDATE tasks SET source = 'human' WHERE id = $1`, [briefTaskId]);
    await pool.query(
      `INSERT INTO user_agent_trials (user_id, identity_key, started_at, ends_at, daily_allowance_cents)
       VALUES ($1::uuid, $2, now(), now() + interval '7 days', 271)`,
      [fixture.userId, `brief-trial-${fixture.userId}`],
    );
    const claim = (taskId: string, purpose: "task_execution" | "human_briefing") =>
      claimAgentSessionForTurn(runtimePool(pool), {
        taskId,
        provider: "claude",
        cwdPath: `/tmp/${taskId}`,
        turnId: randomUUID(),
        purpose,
        trialAdmissionUserId: fixture.userId,
      });

    // An Agent chat is running: a brief to a designer still starts.
    await claim(fixture.taskId, "task_execution");
    await expect(claim(briefTaskId, "human_briefing")).resolves.toMatchObject({ alreadyRunning: false });
    // The running brief does not take the slot; the running Agent chat still does.
    await expect(claim(laterTaskId, "task_execution")).rejects.toMatchObject({ statusCode: 409 });
    await pool.query(`UPDATE agent_sessions SET status = 'idle' WHERE task_id = $1`, [fixture.taskId]);
    await expect(claim(laterTaskId, "task_execution")).resolves.toMatchObject({ alreadyRunning: false });
  });

  test("trial admission follows the message author on a shared task", async () => {
    const fixture = await seedProjectTask(pool, teamIds);
    const collaboratorId = randomUUID();
    const sharedTaskId = randomUUID();
    const existingSessionId = randomUUID();
    const existingTurnId = randomUUID();
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id)
       SELECT $1, $2, 'x', 'collaborator', team_id FROM users WHERE id = $3`,
      [collaboratorId, `${collaboratorId}@test.local`, fixture.userId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
       SELECT $1, 'shared', team_id, $2, project_id FROM tasks WHERE id = $3`,
      [sharedTaskId, collaboratorId, fixture.taskId],
    );
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
       VALUES ($1, $2, 'claude', $3, 'queued')`,
      [existingSessionId, sharedTaskId, `/tmp/${sharedTaskId}`],
    );
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
       VALUES ($1, $2, 1, 'user', 'message', $3::jsonb)`,
      [
        existingTurnId,
        existingSessionId,
        JSON.stringify({ type: "message", role: "user", text: "shared", author: { id: fixture.userId } }),
      ],
    );
    await pool.query(
      `INSERT INTO user_agent_trials (user_id, identity_key, started_at, ends_at, daily_allowance_cents)
       VALUES ($1::uuid, $2, now(), now() + interval '7 days', 271)`,
      [fixture.userId, `shared-task-trial-${fixture.userId}`],
    );

    await expect(
      claimAgentSessionForTurn(runtimePool(pool), {
        taskId: fixture.taskId,
        provider: "claude",
        cwdPath: `/tmp/${fixture.taskId}`,
        turnId: randomUUID(),
        trialAdmissionUserId: fixture.userId,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  test("a queued collaborator claim does not block the shared task owner", async () => {
    const fixture = await seedProjectTask(pool, teamIds);
    const collaboratorId = randomUUID();
    const collaboratorTaskId = randomUUID();
    const ownerSecondTaskId = randomUUID();
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id)
       SELECT $1, $2, 'x', 'collaborator', team_id FROM users WHERE id = $3`,
      [collaboratorId, `${collaboratorId}@test.local`, fixture.userId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
       SELECT $1, 'collaborator shared', team_id, $2, project_id FROM tasks WHERE id = $3`,
      [collaboratorTaskId, fixture.userId, fixture.taskId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
       SELECT $1, 'owner second', team_id, created_by, project_id FROM tasks WHERE id = $2`,
      [ownerSecondTaskId, fixture.taskId],
    );
    await pool.query(
      `INSERT INTO user_agent_trials (user_id, identity_key, started_at, ends_at, daily_allowance_cents)
       VALUES ($1::uuid, $2, now(), now() + interval '7 days', 271),
              ($3::uuid, $4, now(), now() + interval '7 days', 271)`,
      [fixture.userId, `owner-trial-${fixture.userId}`, collaboratorId, `collaborator-trial-${collaboratorId}`],
    );

    await claimAgentSessionForTurn(runtimePool(pool), {
      taskId: collaboratorTaskId,
      provider: "claude",
      cwdPath: `/tmp/${collaboratorTaskId}`,
      turnId: randomUUID(),
      trialAdmissionUserId: collaboratorId,
    });

    await expect(
      claimAgentSessionForTurn(runtimePool(pool), {
        taskId: ownerSecondTaskId,
        provider: "claude",
        cwdPath: `/tmp/${ownerSecondTaskId}`,
        turnId: randomUUID(),
        trialAdmissionUserId: fixture.userId,
      }),
    ).resolves.toMatchObject({ alreadyRunning: false });

    const collaboratorSecondTaskId = randomUUID();
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
       SELECT $1, 'collaborator second', team_id, $2, project_id FROM tasks WHERE id = $3`,
      [collaboratorSecondTaskId, collaboratorId, fixture.taskId],
    );
    await expect(
      claimAgentSessionForTurn(runtimePool(pool), {
        taskId: collaboratorSecondTaskId,
        provider: "claude",
        cwdPath: `/tmp/${collaboratorSecondTaskId}`,
        turnId: randomUUID(),
        trialAdmissionUserId: collaboratorId,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});

async function seedProjectTask(pool: PgPool, teamIds: string[]) {
  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  const taskId = randomUUID();
  teamIds.push(teamId);
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'claim-rollout', $2)`, [
    teamId,
    `claim-rollout-${teamId}`,
  ]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'claim', $3)`, [
    userId,
    `claim-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO projects (id, team_id, name, slug, created_by) VALUES ($1, $2, 'P', $3, $4)`, [
    projectId,
    teamId,
    `p-${projectId}`,
    userId,
  ]);
  await pool.query(`INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'claim', $2, $3, $4)`, [
    taskId,
    teamId,
    userId,
    projectId,
  ]);
  return { projectId, taskId, userId };
}

async function insertState(pool: PgPool, projectId: string, state: string): Promise<void> {
  await insertStateWithClient(pool as unknown as SqlClient, projectId, state);
}

interface SqlClient {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

async function insertStateWithClient(client: SqlClient, projectId: string, state: string): Promise<void> {
  await client.query(
    `INSERT INTO project_workspace_rollout_state (project_id, operation_id, state, error_code)
     VALUES ($1, $2, $3, $4)`,
    [projectId, randomUUID(), state, state === "failed" ? "TEST_FAILURE" : null],
  );
}

async function waitUntilBlocked(isSettled: () => boolean): Promise<void> {
  for (let index = 0; index < 20; index++) {
    if (isSettled()) throw new Error("claim unexpectedly settled while project lock was held");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function runtimePool(pool: PgPool): RuntimePgPool {
  return pool as unknown as RuntimePgPool;
}
