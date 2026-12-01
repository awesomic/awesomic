/**
 * Real-Postgres semantics of the legacy repair drain: which durable rows it is
 * allowed to close, and what it leaves untouched. The focused sibling covers the
 * decision and statement order; this covers the SQL against real migrations.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { PgPool as RuntimePgPool } from "@/db/pool.ts";
import { drainLegacyDomainFollowUp, LEGACY_DOMAIN_FOLLOW_UP_DRAIN_MARKER } from "@/queue/legacy-follow-up-drain.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("legacy domain follow-up drain against Postgres", () => {
  let pool: PgPool;
  const teamIds: string[] = [];

  beforeAll(async () => {
    pool = await getTestPool();
  });

  afterAll(async () => {
    if (teamIds.length === 0) return;
    await pool.query(`DELETE FROM tasks WHERE team_id = ANY($1::uuid[])`, [teamIds]);
    await pool.query(`DELETE FROM projects WHERE team_id = ANY($1::uuid[])`, [teamIds]);
    await pool.query(`DELETE FROM users WHERE team_id = ANY($1::uuid[])`, [teamIds]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [teamIds]);
  });

  async function seed(input: { sessionStatus?: string; followUpKind?: string; internalKind?: string } = {}) {
    const teamId = randomUUID();
    const userId = randomUUID();
    const projectId = randomUUID();
    const taskId = randomUUID();
    const sessionId = randomUUID();
    const userTurnId = randomUUID();
    const repairTurnId = randomUUID();
    teamIds.push(teamId);

    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'drain', $2)`, [teamId, `drain-${teamId}`]);
    await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'drain', $3)`, [
      userId,
      `drain-${userId}@test.local`,
      teamId,
    ]);
    await pool.query(`INSERT INTO projects (id, team_id, name, slug, created_by) VALUES ($1, $2, 'P', $3, $4)`, [
      projectId,
      teamId,
      `p-${projectId}`,
      userId,
    ]);
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id, status) VALUES ($1, 'drain', $2, $3, $4, 'running')`,
      [taskId, teamId, userId, projectId],
    );
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, status, cwd_path) VALUES ($1, $2, 'claude', $3, $4)`,
      [sessionId, taskId, input.sessionStatus ?? "running", `/tmp/${taskId}`],
    );
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
       VALUES ($1, $2, 1, 'user', 'message', $3::jsonb)`,
      [userTurnId, sessionId, JSON.stringify({ type: "message", role: "user", text: "make me a deck" })],
    );
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, parent_id)
       VALUES ($1, $2, 2, 'system', 'message', $3::jsonb, $4)`,
      [
        repairTurnId,
        sessionId,
        JSON.stringify({
          type: "message",
          role: "user",
          text: "",
          internal_kind: input.internalKind ?? "sandbox_server_follow_up",
          parent_turn_id: userTurnId,
          follow_up_kind: input.followUpKind ?? "presentation_repair",
        }),
        userTurnId,
      ],
    );
    return { taskId, sessionId, userTurnId, repairTurnId };
  }

  const drain = (f: { sessionId: string; taskId: string; repairTurnId: string }) =>
    drainLegacyDomainFollowUp(pool as unknown as RuntimePgPool, {
      sessionId: f.sessionId,
      taskId: f.taskId,
      turnId: f.repairTurnId,
    });

  const statuses = async (f: { taskId: string; sessionId: string }) => ({
    task: (await pool.query<{ status: string }>(`SELECT status FROM tasks WHERE id = $1`, [f.taskId])).rows[0]?.status,
    session: (await pool.query<{ status: string }>(`SELECT status FROM agent_sessions WHERE id = $1`, [f.sessionId]))
      .rows[0]?.status,
  });

  test("closes the session and its task, and a redelivery settles nothing more", async () => {
    const fixture = await seed();

    await expect(drain(fixture)).resolves.toBe("settled");
    expect(await statuses(fixture)).toEqual({ task: "completed", session: "idle" });

    const marker = await pool.query<{ drained_by: string | null }>(
      `SELECT content->>'drained_by' AS drained_by FROM agent_messages WHERE id = $1`,
      [fixture.repairTurnId],
    );
    expect(marker.rows[0]?.drained_by).toBe(LEGACY_DOMAIN_FOLLOW_UP_DRAIN_MARKER);

    await expect(drain(fixture)).resolves.toBe("already_drained");
  });

  test("leaves a session alone once the user has spoken again", async () => {
    const fixture = await seed();
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
       VALUES ($1, $2, 3, 'user', 'message', $3::jsonb)`,
      [randomUUID(), fixture.sessionId, JSON.stringify({ type: "message", role: "user", text: "actually, change it" })],
    );

    await expect(drain(fixture)).resolves.toBe("not_drainable");
    expect(await statuses(fixture)).toEqual({ task: "running", session: "running" });
  });

  test("leaves a session that already reached its own outcome", async () => {
    const fixture = await seed({ sessionStatus: "error" });

    await expect(drain(fixture)).resolves.toBe("not_drainable");
    expect(await statuses(fixture)).toEqual({ task: "running", session: "error" });
  });

  test("refuses a row that is not the exact server-repair discriminator", async () => {
    const wrongKind = await seed({ followUpKind: "arbitrary_repair" });
    await expect(drain(wrongKind)).resolves.toBe("not_drainable");
    expect(await statuses(wrongKind)).toEqual({ task: "running", session: "running" });

    const wrongInternalKind = await seed({ internalKind: "something_else" });
    await expect(drain(wrongInternalKind)).resolves.toBe("not_drainable");
    expect(await statuses(wrongInternalKind)).toEqual({ task: "running", session: "running" });
  });

  test("refuses a repair row whose parent is not an accepted user turn", async () => {
    const fixture = await seed();
    await pool.query(`UPDATE agent_messages SET role = 'assistant' WHERE id = $1`, [fixture.userTurnId]);

    await expect(drain(fixture)).resolves.toBe("not_drainable");
    expect(await statuses(fixture)).toEqual({ task: "running", session: "running" });
  });

  test("refuses a repair row belonging to another session", async () => {
    const fixture = await seed();
    const other = await seed();

    await expect(
      drainLegacyDomainFollowUp(pool as unknown as RuntimePgPool, {
        sessionId: other.sessionId,
        taskId: other.taskId,
        turnId: fixture.repairTurnId,
      }),
    ).resolves.toBe("not_drainable");
    expect(await statuses(other)).toEqual({ task: "running", session: "running" });
    expect(await statuses(fixture)).toEqual({ task: "running", session: "running" });
  });
});
