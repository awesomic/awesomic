/**
 * §37 PR-1 — requireTaskViewer / requireAgentSessionViewer (real DB).
 *
 * The transcript route (GET /tasks/:id, GET /agent/tasks/:id/session) and the
 * SSE chat-event replay are VIEW surfaces. They must gate on the project access
 * model, so a teammate who is NOT a collaborator of a PRIVATE project can no
 * longer read its chat (Bug B), while collaborators + owner + team-visible
 * members still can.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgPool } from "../../__tests__/setup.ts";
import { createAgentSessionStore } from "../../agent/session.ts";
import { seedWorkspace } from "../../agent/workspace.ts";
import type { AuthContext } from "./auth.ts";
import { requireAgentSessionViewer, requireTaskViewer } from "./require-owner.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("requireTaskViewer / requireAgentSessionViewer (project model)", () => {
  let pool: PgPool;
  let root: string;
  let taskId: string;
  let sessionId: string;
  const teamA = randomUUID();
  const teamB = randomUUID();
  const owner = randomUUID();
  const collaborator = randomUUID();
  const teammate = randomUUID();
  const projectId = randomUUID();

  beforeAll(async () => {
    pool = await getTestPool();
    root = await mkdtemp(join(tmpdir(), "viewer-"));
    for (const id of [teamA, teamB]) {
      await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'v', $2)`, [id, `v-${id}`]);
    }
    const mkUser = (id: string, team: string) =>
      pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'u', $3)`, [
        id,
        `u-${id}@test.local`,
        team,
      ]);
    await mkUser(owner, teamA);
    await mkUser(collaborator, teamB);
    await mkUser(teammate, teamA);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
       VALUES ($1, $2, 'priv', $3, 'private', 'edit', $4)`,
      [projectId, teamA, `priv-${projectId}`, owner],
    );
    await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor')`, [
      projectId,
      collaborator,
    ]);
    // The collaborator still belongs to the project's team while working from their own.
    await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'member')`, [
      teamA,
      collaborator,
    ]);
    taskId = randomUUID();
    await pool.query(`INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'v', $2, $3, $4)`, [
      taskId,
      teamA,
      owner,
      projectId,
    ]);
    const seeded = await seedWorkspace({ taskId, artifactsRoot: root, taskBrief: "hi", designMd: "# d" });
    const store = createAgentSessionStore(pool);
    const session = await store.getOrCreate({ taskId, provider: "claude", cwdPath: seeded.cwdPath });
    sessionId = session.id;
  });

  afterAll(async () => {
    if (taskId) await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    await pool.query(`DELETE FROM project_collaborators WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.query(`DELETE FROM users WHERE team_id = ANY($1::uuid[])`, [[teamA, teamB]]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [[teamA, teamB]]);
    if (root) await rm(root, { recursive: true, force: true });
  });

  const ctx = (userId: string, teamId: string | null): AuthContext => ({
    userId,
    email: "u@test.local",
    name: "u",
    userRole: "user",
    sessionToken: "tok",
    teamId,
    teamName: "t",
    teamRole: "member",
  });

  test("owner can view task + session", async () => {
    await expect(requireTaskViewer(pool, taskId, ctx(owner, teamA))).resolves.toBeUndefined();
    await expect(requireAgentSessionViewer(pool, sessionId, ctx(owner, teamA))).resolves.toBeUndefined();
  });

  test("collaborator can view task + session", async () => {
    await expect(requireTaskViewer(pool, taskId, ctx(collaborator, teamB))).resolves.toBeUndefined();
    await expect(requireAgentSessionViewer(pool, sessionId, ctx(collaborator, teamB))).resolves.toBeUndefined();
  });

  test("non-collaborator teammate is DENIED task + session (Bug B)", async () => {
    await expect(requireTaskViewer(pool, taskId, ctx(teammate, teamA))).rejects.toThrow(/access/);
    await expect(requireAgentSessionViewer(pool, sessionId, ctx(teammate, teamA))).rejects.toThrow(/access/);
  });
});
