/**
 * A project collaborator whose current team is another team (they still belong
 * to the project's team) works like a member while the grant exists, and loses
 * the project, its chats and turns when the collaborator row is removed. Real
 * DB: the access rules are SQL.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AgentSessionStore } from "@/agent/session.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import {
  requireAgentSessionOwnerOrAdmin,
  requireCommentEditor,
  requireCommentResolver,
  requireTaskEditor,
} from "@/api/middleware/require-owner.ts";
import { createTaskStore } from "@/api/task-db.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { setChatPinned } from "@/tasks/chat-pins.ts";
import { getTestPool, isDbReachable, type PgPool } from "../../../__tests__/setup.ts";
import { createAgentCwdHandler } from "../agent-cwd.ts";
import { createFilesRoutes } from "../files.ts";
import { createProjectsRoutes } from "../projects.ts";
import { createTasksHandlers } from "../tasks.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("collaborator from another team", () => {
  let pool: PgPool;
  const clientTeam = randomUUID();
  const talentTeam = randomUUID();
  const owner = randomUUID();
  const talent = randomUUID();
  const project = randomUUID();
  const ownerTask = randomUUID();
  const ownerSession = randomUUID();

  const ctx = (userId: string, teamId: string, teamRole = "member"): AuthContext => ({
    userId,
    email: `${userId}@test.local`,
    name: "u",
    userRole: "user",
    sessionToken: "tok",
    teamId,
    teamName: "t",
    teamRole,
  });
  const ownerCtx = () => ctx(owner, clientTeam, "owner");
  const talentCtx = () => ctx(talent, talentTeam);

  beforeAll(async () => {
    pool = await getTestPool();
    for (const id of [clientTeam, talentTeam]) {
      await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'x-team', $2)`, [id, `x-team-${id}`]);
    }
    for (const [id, team] of [
      [owner, clientTeam],
      [talent, talentTeam],
    ] as const) {
      await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'u', $3)`, [
        id,
        `x-${id}@test.local`,
        team,
      ]);
      await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'member')`, [team, id]);
    }
    // A project role needs a membership in the project's team; the talent works from their own.
    await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'member')`, [
      clientTeam,
      talent,
    ]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
       VALUES ($1, $2, 'client project', $3, 'private', 'edit', $4)`,
      [project, clientTeam, `client-${project}`, owner],
    );
    await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor')`, [
      project,
      talent,
    ]);
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'brief', $2, $3, $4)`,
      [ownerTask, clientTeam, owner, project],
    );
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'claude', '/tmp/x-team-owner')`,
      [ownerSession, ownerTask],
    );
  });

  afterAll(async () => {
    // An upload session left behind looks like orphan cleanup work to the chunk
    // worker, which then claims it ahead of later suites' sessions in a shared DB.
    await pool.query(`DELETE FROM project_file_upload_sessions WHERE project_id = $1`, [project]);
    await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [project]);
    await pool.query(`DELETE FROM agent_task_comments WHERE task_id IN (SELECT id FROM tasks WHERE project_id = $1)`, [
      project,
    ]);
    await pool.query(`DELETE FROM tasks WHERE project_id = $1`, [project]);
    await pool.query(`DELETE FROM project_collaborators WHERE project_id = $1`, [project]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [project]);
    await pool.query(`DELETE FROM memberships WHERE team_id = ANY($1::uuid[])`, [[clientTeam, talentTeam]]);
    await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [[owner, talent]]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [[clientTeam, talentTeam]]);
  });

  const tasks = () => createTasksHandlers(createTaskStore(pool), pool);
  const projects = () => createProjectsRoutes(pool, createTaskStore(pool));
  const projectTasksIds = async (c: AuthContext): Promise<string[]> => {
    const res = await projects().listProjectTasks(new Request(`http://localhost/projects/${project}/tasks`), c);
    expect(res.status).toBe(200);
    return ((await res.json()) as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id);
  };
  const createTalentChat = async (): Promise<string> => {
    const res = await tasks().handleCreateTask(
      new Request("http://localhost/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ brief: "", title: "talent chat", project_id: project }),
      }),
      talentCtx(),
    );
    expect(res.status).toBe(201);
    const id = ((await res.json()) as { id: string }).id;
    // A started chat has a session; empty drafts are hidden from every list.
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES (gen_random_uuid(), $1, 'claude', '/tmp/x-team-talent')`,
      [id],
    );
    return id;
  };
  const sessionOf = async (taskId: string): Promise<string> =>
    (await pool.query<{ id: string }>(`SELECT id FROM agent_sessions WHERE task_id = $1`, [taskId])).rows[0]!.id;

  test("a chat they create belongs to the project's team and both sides see every chat", async () => {
    const talentTask = await createTalentChat();
    const row = await pool.query<{ team_id: string; created_by: string }>(
      `SELECT team_id, created_by FROM tasks WHERE id = $1`,
      [talentTask],
    );
    expect(row.rows[0]).toEqual({ team_id: clientTeam, created_by: talent });

    expect(await projectTasksIds(ownerCtx())).toEqual(expect.arrayContaining([ownerTask, talentTask]));
    expect(await projectTasksIds(talentCtx())).toEqual(expect.arrayContaining([ownerTask, talentTask]));
  });

  test("their uploads land in the project's team storage", async () => {
    const routes = createFilesRoutes(pool, { artifactsRoot: "/tmp/x-team-artifacts", storage: {} as StorageDriver });
    const init = await routes.uploadInit(
      new Request("http://x/files/upload-init", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          project_id: project,
          name: "brief.png",
          mime_type: "image/png",
          size_bytes: 10,
          idempotency_key: randomUUID(),
        }),
      }),
      talentCtx(),
    );
    expect(init.status).toBe(201);
    const fileId = ((await init.json()) as { file_id: string }).file_id;
    const row = await pool.query<{ storage_path: string }>(`SELECT storage_path FROM project_files WHERE id = $1`, [
      fileId,
    ]);
    expect(row.rows[0]?.storage_path.startsWith(`teams/${clientTeam}/projects/${project}/`)).toBe(true);
  });

  test("they can edit the project's chats and act on its sessions", async () => {
    await expect(requireTaskEditor(pool, ownerTask, talentCtx())).resolves.toBeUndefined();
    await expect(requireAgentSessionOwnerOrAdmin(pool, ownerSession, talentCtx())).resolves.toBeUndefined();
    const rename = await tasks().handleUpdateTask(
      new Request(`http://localhost/tasks/${ownerTask}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "renamed by talent" }),
      }),
      ownerTask,
      talentCtx(),
    );
    expect(rename.status).toBe(200);
  });

  test("removing the collaborator row closes the project, their chats and new turns", async () => {
    const talentTask = await createTalentChat();
    const talentSession = await sessionOf(talentTask);
    const comment = (
      await pool.query<{ id: string }>(
        `INSERT INTO agent_task_comments (task_id, author_id, text) VALUES ($1, $2, 'fix the hero') RETURNING id`,
        [talentTask, talent],
      )
    ).rows[0]!.id;
    await pool.query(
      `INSERT INTO agent_session_file_shares (session_id, path, visibility, created_by)
       VALUES ($1, 'notes.md', 'private', $2)`,
      [talentSession, talent],
    );
    const cwd = createAgentCwdHandler(pool, {} as AgentSessionStore, () => {}, {} as StorageDriver);
    // Their own chat's comments and files stay theirs while the grant exists.
    await expect(requireCommentEditor(pool, comment, talentCtx())).resolves.toBeUndefined();
    // Past the access gate, the missing file on disk answers 404.
    await expect(cwd.getShare(new Request("http://x"), talentSession, "notes.md", talentCtx())).rejects.toMatchObject({
      statusCode: 404,
    });

    await pool.query(`DELETE FROM project_collaborators WHERE project_id = $1 AND user_id = $2`, [project, talent]);
    try {
      await expect(
        projects().getProject(new Request(`http://localhost/projects/${project}`), talentCtx()),
      ).rejects.toMatchObject({ statusCode: 404 });
      await expect(
        tasks().handleGetTask(new Request("http://localhost"), talentTask, talentCtx()),
      ).rejects.toMatchObject({ statusCode: 403 });
      // POST /agent/message is gated by requireTaskEditor.
      await expect(requireTaskEditor(pool, talentTask, talentCtx())).rejects.toMatchObject({ statusCode: 403 });
      await expect(requireAgentSessionOwnerOrAdmin(pool, ownerSession, talentCtx())).rejects.toMatchObject({
        statusCode: 403,
      });

      const recents = await tasks().handleListTasks(new Request("http://localhost/tasks"), talentCtx());
      const recentIds = ((await recents.json()) as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id);
      expect(recentIds).not.toContain(talentTask);

      // Authorship of a comment or a file share does not outlive the grant.
      await expect(requireCommentEditor(pool, comment, talentCtx())).rejects.toMatchObject({ statusCode: 403 });
      await expect(requireCommentResolver(pool, comment, talentCtx())).rejects.toMatchObject({ statusCode: 403 });
      const publish = new Request("http://x", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ visibility: "public" }),
      });
      await expect(cwd.updateShare(publish, talentSession, "notes.md", talentCtx())).rejects.toMatchObject({
        statusCode: 403,
      });
      await expect(cwd.getShare(new Request("http://x"), talentSession, "notes.md", talentCtx())).rejects.toMatchObject(
        { statusCode: 403 },
      );

      // The client still owns and sees the chat.
      expect(await projectTasksIds(ownerCtx())).toContain(talentTask);
    } finally {
      await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor')`, [
        project,
        talent,
      ]);
    }
  });

  test("a viewer, from another team or the same one, cannot start a chat billed to the project", async () => {
    const outsider = randomUUID();
    const teammate = randomUUID();
    for (const [id, team] of [
      [outsider, talentTeam],
      [teammate, clientTeam],
    ] as const) {
      await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'u', $3)`, [
        id,
        `x-${id}@test.local`,
        team,
      ]);
      await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'member')`, [team, id]);
      if (team !== clientTeam) {
        await pool.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'member')`, [
          clientTeam,
          id,
        ]);
      }
      await pool.query(`INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'viewer')`, [
        project,
        id,
      ]);
    }
    try {
      for (const viewer of [ctx(outsider, talentTeam), ctx(teammate, clientTeam)]) {
        await expect(
          tasks().handleCreateTask(
            new Request("http://localhost/tasks", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ brief: "", title: "viewer chat", project_id: project }),
            }),
            viewer,
          ),
        ).rejects.toMatchObject({ statusCode: 403 });
      }
      const created = await pool.query(`SELECT 1 FROM tasks WHERE project_id = $1 AND title = 'viewer chat'`, [
        project,
      ]);
      expect(created.rowCount).toBe(0);
    } finally {
      await pool.query(`DELETE FROM project_collaborators WHERE project_id = $1 AND user_id = ANY($2::uuid[])`, [
        project,
        [outsider, teammate],
      ]);
      await pool.query(`DELETE FROM memberships WHERE user_id = ANY($1::uuid[])`, [[outsider, teammate]]);
      await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [[outsider, teammate]]);
    }
  });

  test("a same-team member loses their own chat after leaving a private project's grant", async () => {
    const member = randomUUID();
    const memberTask = randomUUID();
    await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'u', $3)`, [
      member,
      `x-${member}@test.local`,
      clientTeam,
    ]);
    try {
      await pool.query(
        `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'mine', $2, $3, $4)`,
        [memberTask, clientTeam, member, project],
      );
      await expect(requireTaskEditor(pool, memberTask, ctx(member, clientTeam))).rejects.toThrow(/access/);
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [memberTask]);
      await pool.query(`DELETE FROM users WHERE id = $1`, [member]);
    }
  });

  test("a star is the caller's own and keeps an older chat in the project list", async () => {
    const newer = await createTalentChat();
    const listAs = async (c: AuthContext, path: string) => {
      const res =
        path === "/tasks"
          ? await tasks().handleListTasks(new Request("http://localhost/tasks"), c)
          : await projects().listProjectTasks(new Request(`http://localhost/projects/${project}/tasks${path}`), c);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { tasks: Array<{ id: string; pinned: boolean }> };
      return new Map(body.tasks.map((task) => [task.id, task.pinned]));
    };
    await setChatPinned(pool, { userId: owner, taskId: ownerTask, pinned: true });
    try {
      // The page holds only the newest chat; the owner's star brings the older one along.
      const ownerPage = await listAs(ownerCtx(), "?limit=1");
      expect(ownerPage.get(newer)).toBe(false);
      expect(ownerPage.get(ownerTask)).toBe(true);
      expect((await listAs(ownerCtx(), "/tasks")).get(ownerTask)).toBe(true);

      // The collaborator sees the same chats without the owner's star.
      const talentPage = await listAs(talentCtx(), "?limit=1");
      expect([...talentPage.entries()]).toEqual([[newer, false]]);
      expect([...(await listAs(talentCtx(), "")).values()]).not.toContain(true);
      expect([...(await listAs(talentCtx(), "/tasks")).values()]).not.toContain(true);
    } finally {
      await setChatPinned(pool, { userId: owner, taskId: ownerTask, pinned: false });
    }
  });
});
