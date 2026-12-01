import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { publishTestChatContext } from "@/agent/__tests__/chat-context-fixture.ts";
import { resolveProjectWorkspacePath, resolveTaskWorkspacePath } from "@/agent/workspace.ts";
import { resolveProjectDriveRecordPath } from "@/sandbox/project-drive.ts";
import { ARTIFACT_PATHS } from "@/shared/index.ts";
import { getTestPool, isDbReachable, type PgPool } from "../../../__tests__/setup.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import { createTaskStore } from "../../task-db.ts";
import { createTasksHandlers } from "../tasks.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("DELETE /tasks/:id allocation race (database)", () => {
  let pool: PgPool;
  const teamIds: string[] = [];

  beforeAll(async () => {
    pool = await getTestPool();
  });

  afterAll(async () => {
    if (!pool || teamIds.length === 0) return;
    await pool.query(`DELETE FROM projects WHERE team_id = ANY($1::uuid[])`, [teamIds]);
    await pool.query(`DELETE FROM users WHERE team_id = ANY($1::uuid[])`, [teamIds]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [teamIds]);
  });

  test("removes a concurrently allocated project context after newest cwd rolls back to task mode", async () => {
    const teamId = randomUUID();
    const userId = randomUUID();
    const projectId = randomUUID();
    const taskId = randomUUID();
    const sessionId = randomUUID();
    const siblingTaskId = randomUUID();
    const siblingSessionId = randomUUID();
    const siblingMessageId = randomUUID();
    const siblingSlug = "sibling-delete-race";
    const slug = "allocation-before-delete-lock";
    const cwdPath = resolveProjectWorkspacePath(projectId);
    const taskCwdPath = resolveTaskWorkspacePath(taskId);
    const cleanupRoot = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR, "_chat-context-delete");
    const cleanupTombstone = join(cleanupRoot, taskId);
    const cleanupMarker = join(cleanupRoot, `${taskId}.json`);
    teamIds.push(teamId);

    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'delete-race', $2)`, [
      teamId,
      `delete-race-${teamId}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id)
         VALUES ($1, $2, 'x', 'Delete Race', $3)`,
      [userId, `delete-race-${userId}@test.local`, teamId],
    );
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, kind, status, created_by)
         VALUES ($1, $2, 'Delete Race', $3, 'standard', 'active', $4)`,
      [projectId, teamId, `delete-race-${projectId}`, userId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
         VALUES ($1, 'Delete Race', $3, $4, $5),
                ($2, 'Sibling Delete Race', $3, $4, $5)`,
      [taskId, siblingTaskId, teamId, userId, projectId],
    );
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
         VALUES ($1, $3, 'codex', $5, 'idle'),
                ($2, $4, 'codex', $6, 'idle')`,
      [sessionId, siblingSessionId, taskId, siblingTaskId, taskCwdPath, cwdPath],
    );
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', '{"text":"sibling"}'::jsonb)`,
      [siblingMessageId, siblingSessionId],
    );
    await mkdir(cwdPath, { recursive: true, mode: 0o700 });
    const targetContextPath = await publishTestChatContext(cwdPath, slug, taskId);
    const siblingContextPath = await publishTestChatContext(cwdPath, siblingSlug, siblingTaskId);
    await pool.query(
      `INSERT INTO task_chat_contexts (task_id, project_id, slug, initialized_at)
         VALUES ($1, $2, $3, NOW())`,
      [siblingTaskId, projectId, siblingSlug],
    );
    await writeFile(join(targetContextPath, "target.txt"), "target bytes");
    await writeFile(join(siblingContextPath, "sibling.txt"), "sibling bytes");

    const allocator = await pool.connect();
    let allocatorOpen = false;
    try {
      await allocator.query("BEGIN");
      allocatorOpen = true;
      await allocator.query(
        `INSERT INTO task_chat_contexts (task_id, project_id, slug, initialized_at)
           VALUES ($1, $2, $3, NOW())`,
        [taskId, projectId, slug],
      );

      let resolveDeletionPid = (_pid: number) => {};
      const deletionPid = new Promise<number>((resolve) => {
        resolveDeletionPid = resolve;
      });
      const deletionPool = {
        query: pool.query.bind(pool),
        connect: async () => {
          const client = await pool.connect();
          const pid = await client.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`);
          resolveDeletionPid(pid.rows[0]?.pid ?? -1);
          return client;
        },
      } as PgPool;
      const removedTaskPrivatePaths: string[] = [];
      const handlers = createTasksHandlers(createTaskStore(pool), deletionPool, {
        destroyChatSandboxByName: async () => undefined,
        acquireTaskRuntimeLock: async () => ({
          async release() {},
        }),
        removePath: async (path) => {
          removedTaskPrivatePaths.push(path);
        },
        beginTaskDrain: () => ({
          drained: Promise.resolve(),
          commit() {},
          release() {},
        }),
        publishSessionStop: async () => 1,
        stopTaskAppRuntime: async () => ({
          async commit() {},
          async release() {},
        }),
      });
      const ctx: AuthContext = {
        userId,
        email: `delete-race-${userId}@test.local`,
        name: "Delete Race",
        userRole: "user",
        sessionToken: "delete-race-session",
        teamId,
        teamName: "delete-race",
        teamRole: "member",
      };

      const deletion = handlers.handleDeleteTask(
        new Request(`http://localhost/tasks/${taskId}`, { method: "DELETE" }),
        taskId,
        ctx,
      );
      const pid = await deletionPid;
      expect(pid).toBeGreaterThan(0);
      await waitForBlockedBackend(pool, pid);

      await allocator.query("COMMIT");
      allocatorOpen = false;

      expect((await deletion).status).toBe(204);
      await expect(lstat(targetContextPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(siblingContextPath, "sibling.txt"), "utf8")).toBe("sibling bytes");
      expect(await readdir(cleanupTombstone)).toEqual([]);
      expect((await lstat(cleanupMarker)).isFile()).toBe(true);
      expect(removedTaskPrivatePaths).toEqual([
        taskCwdPath,
        resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR, "_checkpoints", taskId),
        resolveProjectDriveRecordPath(resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR, taskId)),
        resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR, "task-previews", `${taskId}.jpg`),
      ]);
      const remaining = await pool.query<{ task_count: string; context_count: string }>(
        `SELECT
             (SELECT COUNT(*)::text FROM tasks WHERE id = $1) AS task_count,
             (SELECT COUNT(*)::text FROM task_chat_contexts WHERE task_id = $1) AS context_count`,
        [taskId],
      );
      expect(remaining.rows[0]).toEqual({ task_count: "0", context_count: "0" });
      const sibling = await pool.query<{
        task_count: string;
        session_count: string;
        message_count: string;
        context_count: string;
      }>(
        `SELECT
             (SELECT COUNT(*)::text FROM tasks WHERE id = $1) AS task_count,
             (SELECT COUNT(*)::text FROM agent_sessions WHERE id = $2 AND task_id = $1) AS session_count,
             (SELECT COUNT(*)::text FROM agent_messages WHERE id = $3 AND session_id = $2) AS message_count,
             (SELECT COUNT(*)::text FROM task_chat_contexts WHERE task_id = $1 AND slug = $4) AS context_count`,
        [siblingTaskId, siblingSessionId, siblingMessageId, siblingSlug],
      );
      expect(sibling.rows[0]).toEqual({
        task_count: "1",
        session_count: "1",
        message_count: "1",
        context_count: "1",
      });
    } finally {
      if (allocatorOpen) await allocator.query("ROLLBACK").catch(() => undefined);
      allocator.release();
      await rm(cwdPath, { recursive: true, force: true });
      await rm(dirname(targetContextPath), { recursive: true, force: true });
      await rm(cleanupTombstone, { recursive: true, force: true });
      await rm(cleanupMarker, { force: true });
    }
  }, 15_000);
});

async function waitForBlockedBackend(pool: PgPool, pid: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const blocked = await pool.query<{ blockers: number[] }>(`SELECT pg_blocking_pids($1) AS blockers`, [pid]);
    if ((blocked.rows[0]?.blockers.length ?? 0) > 0) return;
    await Bun.sleep(10);
  }
  throw new Error(`delete backend ${pid} did not block on the allocator task-row lock`);
}
