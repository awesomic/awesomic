import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgPool } from "../../__tests__/setup.ts";
import { createAgentSessionStore } from "../../agent/session.ts";
import { seedWorkspace } from "../../agent/workspace.ts";
import type { AuthContext } from "./auth.ts";
import { requireAgentSessionEditor, requireTaskEditor } from "./require-owner.ts";

const DB_AVAILABLE = await isDbReachable();
const describeWithDb = DB_AVAILABLE ? describe : describe.skip;

describeWithDb("requireAgentSessionEditor (project model)", () => {
  let pool: PgPool;
  let root: string;
  let taskId: string;
  let sessionId: string;
  const ownerTeamId = randomUUID();
  const collaboratorTeamId = randomUUID();
  const ownerId = randomUUID();
  const taskCreatorId = randomUUID();
  const editorId = randomUUID();
  const viewerId = randomUUID();
  const privateOutsiderId = randomUUID();
  const projectId = randomUUID();

  beforeAll(async () => {
    pool = await getTestPool();
    root = await mkdtemp(join(tmpdir(), "session-editor-"));
    for (const teamId of [ownerTeamId, collaboratorTeamId]) {
      await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'session editor', $2)`, [
        teamId,
        `session-editor-${teamId}`,
      ]);
    }
    const createUser = (userId: string, teamId: string) =>
      pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'u', $3)`, [
        userId,
        `session-editor-${userId}@test.local`,
        teamId,
      ]);
    await createUser(ownerId, ownerTeamId);
    await createUser(taskCreatorId, ownerTeamId);
    await createUser(editorId, collaboratorTeamId);
    await createUser(viewerId, collaboratorTeamId);
    await createUser(privateOutsiderId, ownerTeamId);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
       VALUES ($1, $2, 'private editor project', $3, 'private', 'edit', $4)`,
      [projectId, ownerTeamId, `private-editor-${projectId}`, ownerId],
    );
    await pool.query(
      `INSERT INTO project_collaborators (project_id, user_id, role)
       VALUES ($1, $2, 'editor'), ($1, $3, 'viewer')`,
      [projectId, editorId, viewerId],
    );
    // Collaborators from another current team still belong to the project's team.
    await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')`, [
      ownerTeamId,
      editorId,
      viewerId,
    ]);
    taskId = randomUUID();
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
       VALUES ($1, 'session editor task', $2, $3, $4)`,
      [taskId, ownerTeamId, taskCreatorId, projectId],
    );
    const seeded = await seedWorkspace({
      taskId,
      artifactsRoot: root,
      taskBrief: "authorization fixture",
      designMd: "# authorization fixture",
    });
    const session = await createAgentSessionStore(pool).getOrCreate({
      taskId,
      provider: "claude",
      cwdPath: seeded.cwdPath,
    });
    sessionId = session.id;
  });

  afterAll(async () => {
    if (taskId) await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    await pool.query(`DELETE FROM project_collaborators WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.query(`DELETE FROM users WHERE team_id = ANY($1::uuid[])`, [[ownerTeamId, collaboratorTeamId]]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [[ownerTeamId, collaboratorTeamId]]);
    if (root) await rm(root, { recursive: true, force: true });
  });

  function ctx(
    userId: string,
    teamId: string | null,
    options: { userRole?: "user" | "admin"; teamRole?: "member" | "owner" | "admin" } = {},
  ): AuthContext {
    return {
      userId,
      email: "session-editor@test.local",
      name: "session editor",
      userRole: options.userRole ?? "user",
      sessionToken: "token",
      teamId,
      teamName: teamId ? "team" : null,
      teamRole: options.teamRole ?? "member",
    };
  }

  test("allows the project owner", async () => {
    await expect(requireAgentSessionEditor(pool, sessionId, ctx(ownerId, ownerTeamId))).resolves.toBeUndefined();
  });

  test("denies the task creator who holds no role in the private project", async () => {
    await expect(requireAgentSessionEditor(pool, sessionId, ctx(taskCreatorId, ownerTeamId))).rejects.toThrow(/access/);
  });

  test("allows an explicit editor working from another team", async () => {
    await expect(
      requireAgentSessionEditor(pool, sessionId, ctx(editorId, collaboratorTeamId)),
    ).resolves.toBeUndefined();
    await expect(requireTaskEditor(pool, taskId, ctx(editorId, collaboratorTeamId))).resolves.toBeUndefined();
  });

  test("denies an explicit viewer", async () => {
    await expect(requireAgentSessionEditor(pool, sessionId, ctx(viewerId, collaboratorTeamId))).rejects.toThrow(
      /access/,
    );
    await expect(requireTaskEditor(pool, taskId, ctx(viewerId, collaboratorTeamId))).rejects.toThrow(/access/);
  });

  test("denies a same-team non-collaborator on a private project", async () => {
    await expect(requireAgentSessionEditor(pool, sessionId, ctx(privateOutsiderId, ownerTeamId))).rejects.toThrow(
      /access/,
    );
  });

  test("allows a global admin", async () => {
    await expect(
      requireAgentSessionEditor(pool, sessionId, ctx(randomUUID(), null, { userRole: "admin" })),
    ).resolves.toBeUndefined();
    await expect(
      requireTaskEditor(pool, taskId, ctx(randomUUID(), null, { userRole: "admin" })),
    ).resolves.toBeUndefined();
  });

  test("returns not found for a missing session even to a global admin", async () => {
    await expect(
      requireAgentSessionEditor(pool, randomUUID(), ctx(randomUUID(), null, { userRole: "admin" })),
    ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
  });

  test("returns not found for a missing task even to a global admin", async () => {
    await expect(
      requireTaskEditor(pool, randomUUID(), ctx(randomUUID(), null, { userRole: "admin" })),
    ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
  });
});
