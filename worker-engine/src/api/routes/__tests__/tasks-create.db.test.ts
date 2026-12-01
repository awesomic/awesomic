import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "../../../__tests__/setup.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import { createTaskStore, TASK_CREATE_LOCK_TIMEOUT_MS } from "../../task-db.ts";
import { createTasksHandlers } from "../tasks.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("POST /tasks on a busy project (database)", () => {
  let pool: PgPool;
  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();

  const ctx = (): AuthContext => ({
    userId,
    email: `create-${userId}@test.local`,
    name: "Create",
    userRole: "user",
    sessionToken: "t",
    teamId,
    teamName: "Create",
    teamRole: "member",
  });
  const post = (key: string) =>
    new Request("http://localhost/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify({ brief: "hello", project_id: projectId }),
    });
  const draftCount = async () =>
    Number((await pool.query(`SELECT count(*) FROM tasks WHERE project_id = $1`, [projectId])).rows[0].count);

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'create', $2)`, [teamId, `create-${teamId}`]);
    await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'Create', $3)`, [
      userId,
      `create-${userId}@test.local`,
      teamId,
    ]);
    await pool.query(`INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'member')`, [userId, teamId]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, kind, status, created_by)
         VALUES ($1, $2, 'Create', $3, 'standard', 'active', $4)`,
      [projectId, teamId, `create-${projectId}`, userId],
    );
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query(`DELETE FROM tasks WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.query(`DELETE FROM memberships WHERE team_id = $1`, [teamId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  });

  test("a retried submit with the same Idempotency-Key returns the same draft", async () => {
    const handlers = createTasksHandlers(createTaskStore(pool), pool);
    const key = randomUUID();
    const before = await draftCount();

    const first = (await (await handlers.handleCreateTask(post(key), ctx())).json()) as { id: string };
    const second = (await (await handlers.handleCreateTask(post(key), ctx())).json()) as { id: string };

    expect(second.id).toBe(first.id);
    expect(await draftCount()).toBe(before + 1);
  });

  test("a project row held FOR UPDATE yields PROJECT_BUSY within the lock deadline, with no draft", async () => {
    const handlers = createTasksHandlers(createTaskStore(pool), pool);
    const holder = await pool.connect();
    const before = await draftCount();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT id FROM projects WHERE id = $1 FOR UPDATE`, [projectId]);

      const started = Date.now();
      const error = await handlers.handleCreateTask(post(randomUUID()), ctx()).then(
        () => null,
        (err: unknown) => err as { code?: string; statusCode?: number },
      );

      expect(error?.code).toBe("PROJECT_BUSY");
      expect(error?.statusCode).toBe(409);
      expect(Date.now() - started).toBeLessThan(TASK_CREATE_LOCK_TIMEOUT_MS + 3_000);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect(await draftCount()).toBe(before);
  }, 15_000);
});

describe.skipIf(!DB_AVAILABLE)(
  "POST /tasks/:id/duplicate takes the same edit access as starting a chat (database)",
  () => {
    let pool: PgPool;
    const teamId = randomUUID();
    const owner = randomUUID();
    const editor = randomUUID();
    const viewer = randomUUID();
    const outsider = randomUUID();
    const projectId = randomUUID();
    const sourceTask = randomUUID();
    const viewerOwnTask = randomUUID();
    const projectCwd = `/srv/artifacts/projects/${projectId}`;

    const ctx = (userId: string): AuthContext => ({
      userId,
      email: `dup-${userId}@test.local`,
      name: "Dup",
      userRole: "user",
      sessionToken: "t",
      teamId,
      teamName: "Dup",
      teamRole: "member",
    });
    const duplicate = (taskId: string, userId: string) =>
      createTasksHandlers(createTaskStore(pool), pool).handleDuplicateTask(
        new Request(`http://localhost/tasks/${taskId}/duplicate`, { method: "POST" }),
        taskId,
        ctx(userId),
      );
    const copiesBy = async (userId: string) =>
      Number(
        (
          await pool.query(
            `SELECT count(*) FROM tasks WHERE project_id = $1 AND created_by = $2 AND title LIKE '%(copy)'`,
            [projectId, userId],
          )
        ).rows[0].count,
      );

    beforeAll(async () => {
      pool = await getTestPool();
      await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'dup', $2)`, [teamId, `dup-${teamId}`]);
      for (const id of [owner, editor, viewer, outsider]) {
        await pool.query(
          `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'Dup', $3)`,
          [id, `dup-${id}@test.local`, teamId],
        );
        await pool.query(`INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'member')`, [id, teamId]);
      }
      await pool.query(
        `INSERT INTO projects (id, team_id, name, slug, kind, status, visibility, default_access, created_by)
         VALUES ($1, $2, 'Launch site', $3, 'standard', 'active', 'private', 'view', $4)`,
        [projectId, teamId, `dup-${projectId}`, owner],
      );
      await pool.query(
        `INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor'), ($1, $3, 'viewer')`,
        [projectId, editor, viewer],
      );
      // The owner's chat, and an older chat the viewer started before being moved to view-only.
      for (const [taskId, createdBy] of [
        [sourceTask, owner],
        [viewerOwnTask, viewer],
      ] as const) {
        await pool.query(
          `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'Launch page', $2, $3, $4)`,
          [taskId, teamId, createdBy, projectId],
        );
        await pool.query(
          `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES (gen_random_uuid(), $1, 'claude', $2)`,
          [taskId, projectCwd],
        );
      }
    });

    afterAll(async () => {
      if (!pool) return;
      await pool.query(`DELETE FROM tasks WHERE project_id = $1`, [projectId]);
      await pool.query(`DELETE FROM project_collaborators WHERE project_id = $1`, [projectId]);
      await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
      await pool.query(`DELETE FROM memberships WHERE team_id = $1`, [teamId]);
      await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [[owner, editor, viewer, outsider]]);
      await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    });

    test("a teammate who can only view the project cannot duplicate its chat", async () => {
      await expect(duplicate(sourceTask, viewer)).rejects.toMatchObject({ statusCode: 403 });
      expect(await copiesBy(viewer)).toBe(0);
    });

    test("a view-only member cannot duplicate even a chat they started earlier", async () => {
      await expect(duplicate(viewerOwnTask, viewer)).rejects.toMatchObject({ statusCode: 403 });
      expect(await copiesBy(viewer)).toBe(0);
    });

    test("a teammate who is not on the private project cannot duplicate its chat", async () => {
      await expect(duplicate(sourceTask, outsider)).rejects.toMatchObject({ statusCode: 403 });
      expect(await copiesBy(outsider)).toBe(0);
    });

    test("a project editor still gets a copy that works in the same project files", async () => {
      const res = await duplicate(sourceTask, editor);

      expect(res.status).toBe(201);
      const copy = (await res.json()) as { id: string; title: string; project_id: string; created_by: string };
      expect(copy).toMatchObject({ title: "Launch page (copy)", project_id: projectId, created_by: editor });
      const session = await pool.query<{ cwd_path: string }>(`SELECT cwd_path FROM agent_sessions WHERE task_id = $1`, [
        copy.id,
      ]);
      expect(session.rows[0]?.cwd_path).toBe(projectCwd);
    });
  },
);
