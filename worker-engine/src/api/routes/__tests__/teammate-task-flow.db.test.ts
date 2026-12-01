import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { admitsFreeMemberTaskUpdate } from "@/api/middleware/assigned-task-status-allowance.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createTaskStore } from "@/api/task-db.ts";
import { createSidebarNavigationRoutes } from "../sidebar-navigation.ts";
import { createTaskNoteHandler } from "../task-notes.ts";
import { createTasksHandlers } from "../tasks.ts";
import { createTeammateTask, createTeammateTaskHandler } from "../teammate-task.ts";
import { createTeamHandlers } from "../teams.ts";

/**
 * The teammate task flow on real rows, from both seats: the creator assigns (sharing the project
 * when they own it), the assignee finds the task on their own lists, the two talk in its chat
 * without waking the agent, and the roster tells the picker who can work where.
 */

const DB_REACHABLE = await isDbReachable();

describe.skipIf(!DB_REACHABLE)("teammate task flow on real rows", () => {
  let pool: PgPool;
  let teamId: string;
  let editProjectId: string;
  let viewProjectId: string;
  let creator: AuthContext;
  let assignee: AuthContext;
  let bystander: AuthContext;

  async function user(role: "owner" | "member", name: string, jobTitle: string | null = null): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id, job_title) VALUES ($1, $2, 'x', $3, $4, $5)`,
      [id, `flow-${id}@test.local`, name, teamId, jobTitle],
    );
    await pool.query("INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, $3)", [id, teamId, role]);
    return id;
  }

  async function project(defaultAccess: "edit" | "view"): Promise<string> {
    const row = await pool.query<{ id: string }>(
      `INSERT INTO projects (team_id, name, slug, visibility, default_access, kind, status, created_by)
       VALUES ($1, $2, $3, 'team', $4, 'standard', 'active', $5) RETURNING id`,
      [teamId, `Flow ${defaultAccess}`, `flow-${defaultAccess}-${randomUUID()}`, defaultAccess, creator.userId],
    );
    return row.rows[0]?.id as string;
  }

  function post(path: string, body: unknown, key?: string): Request {
    return new Request(`http://test${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) },
      body: JSON.stringify(body),
    });
  }

  beforeAll(async () => {
    pool = await getTestPool();
    teamId = randomUUID();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'flow', $2)`, [teamId, `flow-${teamId}`]);
    const base = { userRole: "user", sessionToken: "token", teamId, teamName: "flow" } as const;
    const creatorId = await user("member", "Olivia Owner");
    const assigneeId = await user("member", "Dana Designer", "Brand designer");
    const bystanderId = await user("member", "Ben Bystander");
    creator = { ...base, userId: creatorId, email: "o@test.local", name: "Olivia Owner", teamRole: "member" };
    assignee = { ...base, userId: assigneeId, email: "d@test.local", name: "Dana Designer", teamRole: "member" };
    bystander = { ...base, userId: bystanderId, email: "b@test.local", name: "Ben Bystander", teamRole: "member" };
    // Olivia created both projects, so she owns them; a plain member only views the second.
    editProjectId = await project("edit");
    viewProjectId = await project("view");
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM tasks WHERE team_id = $1`, [teamId]).catch(() => undefined);
    await pool.query(`DELETE FROM projects WHERE team_id = $1`, [teamId]).catch(() => undefined);
    await pool.query(`DELETE FROM memberships WHERE team_id = $1`, [teamId]).catch(() => undefined);
    await pool.query(`DELETE FROM users WHERE team_id = $1`, [teamId]).catch(() => undefined);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]).catch(() => undefined);
  });

  test("the owner shares a view-only project with the assignee in the same create, and the assignee is notified", async () => {
    const notified: unknown[] = [];
    const handler = createTeammateTaskHandler(pool, { notifyTaskAssigned: (input) => notified.push(input) });
    const res = await handler(
      post("/teammate-tasks", {
        project_id: viewProjectId,
        assignee_id: assignee.userId,
        body: "Refresh the logo",
        add_to_project: true,
      }),
      creator,
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { task_id: string; session_id: string; added_to_project: boolean };
    expect(body.added_to_project).toBe(true);
    const grant = await pool.query<{ role: string; added_by: string }>(
      `SELECT role, added_by FROM project_collaborators WHERE project_id = $1 AND user_id = $2`,
      [viewProjectId, assignee.userId],
    );
    expect(grant.rows).toEqual([{ role: "editor", added_by: creator.userId }]);
    const activity = await pool.query<{ action: string }>(
      `SELECT action FROM project_activity_events WHERE project_id = $1 AND entity_kind = 'share'`,
      [viewProjectId],
    );
    expect(activity.rows.map((row) => row.action)).toContain("permission_changed");
    expect(notified).toEqual([
      { taskId: body.task_id, assigneeId: assignee.userId, creatorName: "Olivia Owner", taskTitle: "Refresh the logo" },
    ]);

    // Without asking, a view-only assignee is still refused, and nothing is shared.
    await pool.query(`DELETE FROM project_collaborators WHERE project_id = $1`, [viewProjectId]);
    await expect(
      createTeammateTask(pool, creator, { projectId: viewProjectId, assigneeId: assignee.userId, body: "No" }, null),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  test("a person may assign a task to themself, and is not pushed about it", async () => {
    const notified: unknown[] = [];
    const res = await createTeammateTaskHandler(pool, { notifyTaskAssigned: (input) => notified.push(input) })(
      post("/teammate-tasks", { project_id: editProjectId, assignee_id: creator.userId, body: "Note to self" }),
      creator,
    );
    expect(res.status).toBe(201);
    expect(notified).toEqual([]);
  });

  test("the assignee finds the task in My tasks, the sidebar and its detail; a bystander's own lists do not", async () => {
    const created = await createTeammateTask(
      pool,
      creator,
      { projectId: editProjectId, assigneeId: assignee.userId, body: "Write the launch post" },
      null,
    );
    const store = createTaskStore(pool);
    const woke: string[] = [];
    const tasks = createTasksHandlers(
      store,
      pool,
      {},
      {
        wakeProjectRuntime: (projectId) => void woke.push(projectId),
      },
    );
    const mine = async (ctx: AuthContext) => {
      const res = await tasks.handleListTasks(new Request("http://test/tasks?scope=mine"), ctx);
      return ((await res.json()) as { tasks: Array<Record<string, unknown>> }).tasks;
    };
    const assigneeRow = (await mine(assignee)).find((task) => task.id === created.task_id);
    expect(assigneeRow).toMatchObject({
      assigned_to: assignee.userId,
      assignee: { id: assignee.userId, name: "Dana Designer" },
      created_by_user: { id: creator.userId, name: "Olivia Owner" },
    });
    expect((await mine(creator)).some((task) => task.id === created.task_id)).toBe(true);
    expect((await mine(bystander)).some((task) => task.id === created.task_id)).toBe(false);

    const sidebar = createSidebarNavigationRoutes(pool);
    const nav = (await (
      await sidebar.list(new Request(`http://test/sidebar-navigation?expanded_project_ids=${editProjectId}`), assignee)
    ).json()) as { projects: Array<{ id: string; chats?: Array<Record<string, unknown>> }> };
    const chat = nav.projects.find((p) => p.id === editProjectId)?.chats?.find((c) => c.id === created.task_id);
    expect(chat).toMatchObject({
      assignee: { id: assignee.userId, name: "Dana Designer" },
      created_by_user: { id: creator.userId, name: "Olivia Owner" },
    });

    const detail = (await (
      await tasks.handleGetTask(new Request("http://test"), created.task_id, assignee)
    ).json()) as {
      assigned_to: string;
      assignee: { job_title: string | null };
      created_by_user: { id: string };
    };
    expect(detail.assigned_to).toBe(assignee.userId);
    expect(detail.assignee.job_title).toBe("Brand designer");
    expect(detail.created_by_user.id).toBe(creator.userId);
    expect(woke).toEqual([editProjectId]);
    await expect(
      tasks.handleGetTask(new Request("http://test"), created.task_id, {
        ...bystander,
        userId: randomUUID(),
        teamId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(woke).toEqual([editProjectId]);

    // My tasks: a Human-tab card for its two people, and on nobody's Agent board.
    const viewerOf = (ctx: AuthContext) => ({
      userId: ctx.userId,
      userRole: ctx.userRole,
      teamId: ctx.teamId,
      teamRole: ctx.teamRole,
    });
    const assigned = await store.list({
      ownedBy: assignee.userId,
      assignment: "assigned",
      source: "agent",
      viewer: viewerOf(assignee),
    });
    expect(assigned.map((task) => task.id)).toContain(created.task_id);
    const bystanderBoard = await store.list({
      teamId,
      orCreatedBy: bystander.userId,
      viewer: viewerOf(bystander),
      source: "agent",
      assignment: "unassigned",
    });
    expect(bystanderBoard.map((task) => task.id)).not.toContain(created.task_id);

    // Done and Reopen are the assignee's to press.
    const done = await tasks.handleUpdateTask(
      new Request("http://test", { method: "PATCH", body: JSON.stringify({ status: "completed" }) }),
      created.task_id,
      assignee,
    );
    expect(done.status).toBe(200);
    const reopened = await tasks.handleUpdateTask(
      new Request("http://test", { method: "PATCH", body: JSON.stringify({ status: "review" }) }),
      created.task_id,
      creator,
    );
    expect(((await reopened.json()) as { status: string }).status).toBe("review");
  });

  test("a note lands in the chat in seq order, queues no turn, marks it read for its author and pushes the others", async () => {
    const created = await createTeammateTask(
      pool,
      creator,
      { projectId: editProjectId, assigneeId: assignee.userId, body: "Banner sizes" },
      null,
    );
    const published: Array<{ seq: number }> = [];
    const notes: Array<{ authorId: string; messageId: string }> = [];
    const handler = createTaskNoteHandler({
      pool,
      bus: { publish: (event) => published.push(event as { seq: number }) },
      notifier: { notifyTaskNote: (input) => notes.push(input) },
    });
    const send = async (ctx: AuthContext, text: string, key: string) => {
      const res = await handler(post(`/tasks/${created.task_id}/notes`, { body: text }, key), created.task_id, ctx);
      return { status: res.status, body: (await res.json()) as { message_id: string; seq: number } };
    };

    const first = await send(assignee, "Which sizes?", "n1");
    const second = await send(creator, "1200x628 and 1080x1080", "n2");
    expect([first.status, second.status]).toEqual([201, 201]);
    expect([first.body.seq, second.body.seq]).toEqual([2, 3]);
    expect(published.map((event) => event.seq)).toEqual([2, 3]);
    expect(notes.map((note) => note.authorId)).toEqual([assignee.userId, creator.userId]);

    // Two sends racing on one key write one line; neither fails.
    const racing = await Promise.all([send(creator, "Same line", "race"), send(creator, "Same line", "race")]);
    expect(racing.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(racing[0]?.body).toEqual(racing[1]?.body);
    expect(racing[0]?.body.seq).toBe(4);
    await pool.query(`DELETE FROM agent_messages WHERE id = $1`, [racing[0]?.body.message_id]);
    notes.pop();
    published.pop();

    // A retry writes nothing new and pushes nobody again.
    const retry = await send(assignee, "Which sizes?", "n1");
    expect(retry).toEqual({ status: 200, body: first.body });
    expect(notes).toHaveLength(2);

    const rows = await pool.query<{ seq: number; role: string; message_type: string; author: string }>(
      `SELECT m.seq, m.role, m.message_type, m.content->'author'->>'id' AS author
         FROM agent_messages m JOIN agent_sessions s ON s.id = m.session_id
        WHERE s.task_id = $1 ORDER BY m.seq`,
      [created.task_id],
    );
    expect(rows.rows.map((row) => [Number(row.seq), row.role, row.message_type, row.author])).toEqual([
      [1, "user", "message", creator.userId],
      [2, "user", "message", assignee.userId],
      [3, "user", "message", creator.userId],
    ]);
    const session = await pool.query<{ status: string }>(`SELECT status FROM agent_sessions WHERE task_id = $1`, [
      created.task_id,
    ]);
    expect(session.rows[0]?.status).toBe("idle");
    const receipt = await pool.query<{ read: Date }>(
      `SELECT last_read_activity_at AS read FROM chat_read_receipts WHERE user_id = $1 AND task_id = $2`,
      [assignee.userId, created.task_id],
    );
    expect(receipt.rows[0]?.read).toBeInstanceOf(Date);
    // The writer now follows the task, like anyone who writes in a chat.
    const followers = await pool.query<{ user_id: string }>(
      `SELECT user_id FROM task_notification_followers WHERE task_id = $1 AND following`,
      [created.task_id],
    );
    expect(followers.rows.map((row) => row.user_id).sort()).toEqual([creator.userId, assignee.userId].sort());

    // While the agent is working, a note would collide with its lines: refused.
    await pool.query(`UPDATE agent_sessions SET status = 'running' WHERE task_id = $1`, [created.task_id]);
    expect(
      (await handler(post(`/tasks/${created.task_id}/notes`, { body: "Hi" }), created.task_id, assignee).catch(
        (error: { statusCode?: number }) => error,
      )) as { statusCode?: number },
    ).toMatchObject({ statusCode: 409 });

    // Someone without edit access to the project cannot write one.
    await expect(
      handler(post(`/tasks/${created.task_id}/notes`, { body: "Hi" }), created.task_id, {
        ...bystander,
        teamId: randomUUID(),
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  test("the roster tells the picker who can work in a project and whom the viewer last assigned", async () => {
    const res = await createTeamHandlers(pool).handleListMembers(
      new Request(`http://test/teams/members?project_id=${viewProjectId}`),
      creator,
      teamId,
    );
    const body = (await res.json()) as {
      members: Array<{
        id: string;
        project_access: string;
        job_title: string | null;
        last_assigned_by_me_at: string | null;
      }>;
      viewer_can_add_to_project: boolean;
    };
    const byId = new Map(body.members.map((member) => [member.id, member]));
    expect(byId.get(creator.userId)?.project_access).toBe("edit");
    expect(byId.get(bystander.userId)?.project_access).toBe("view");
    expect(byId.get(assignee.userId)?.job_title).toBe("Brand designer");
    expect(byId.get(assignee.userId)?.last_assigned_by_me_at).not.toBeNull();
    expect(byId.get(bystander.userId)?.last_assigned_by_me_at).toBeNull();
    expect(body.viewer_can_add_to_project).toBe(true);

    const asBystander = (await (
      await createTeamHandlers(pool).handleListMembers(
        new Request(`http://test/teams/members?project_id=${viewProjectId}`),
        bystander,
        teamId,
      )
    ).json()) as { viewer_can_add_to_project: boolean };
    expect(asBystander.viewer_can_add_to_project).toBe(false);
  });

  test("the Free-member Done/Reopen allowance reads the real task and session rows", async () => {
    const created = await createTeammateTask(
      pool,
      creator,
      { projectId: editProjectId, assigneeId: assignee.userId, body: "Allowance" },
      null,
    );
    const tokenOf = async (userId: string) => {
      const token = `flow-${randomUUID()}`;
      await pool.query(`INSERT INTO sessions (user_id, token) VALUES ($1, $2)`, [userId, token]);
      return token;
    };
    const req = (body: unknown) =>
      new Request(`http://test/tasks/${created.task_id}`, { method: "PATCH", body: JSON.stringify(body) });
    const done = { status: "completed" };
    expect(await admitsFreeMemberTaskUpdate(pool, req(done), [await tokenOf(assignee.userId)])).toBe(true);
    expect(await admitsFreeMemberTaskUpdate(pool, req(done), [await tokenOf(creator.userId)])).toBe(true);
    expect(await admitsFreeMemberTaskUpdate(pool, req(done), [await tokenOf(bystander.userId)])).toBe(false);
    expect(await admitsFreeMemberTaskUpdate(pool, req({ title: "x" }), [await tokenOf(assignee.userId)])).toBe(false);
    await pool.query(`DELETE FROM sessions WHERE token LIKE 'flow-%'`);
  });
});
