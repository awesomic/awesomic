import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/index.ts";
import { buildServerRouteEntries } from "../../server-route-entries.ts";
import { createTaskStore } from "../../task-db.ts";
import { createSidebarNavigationRoutes } from "../sidebar-navigation.ts";
import { createTaskArchiveRoutes } from "../task-archive.ts";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const TASK_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const ctx: AuthContext = {
  userId: USER_ID,
  email: "not-persisted@example.test",
  name: "Not persisted",
  userRole: "user",
  sessionToken: "secret-not-persisted",
  teamId: null,
  teamName: null,
  teamRole: null,
};

function poolReturning(row: Record<string, unknown> | null, calls: Array<{ sql: string; params: unknown[] }> = []) {
  return {
    calls,
    pool: {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      },
    },
  };
}

describe("task archive boundary", () => {
  test("archiving stamps the row once and leaves an already-archived chat alone", async () => {
    const { pool, calls } = poolReturning({ created_by: USER_ID, team_id: null, project_id: null });
    const response = await createTaskArchiveRoutes(pool as never).archive(
      new Request(`http://x/tasks/${TASK_ID}/archive`, { method: "POST" }),
      TASK_ID,
      ctx,
    );
    expect(response.status).toBe(204);
    expect(calls[1]?.sql).toContain("SET archived_at = now()");
    expect(calls[1]?.sql).toContain("archived_at IS NULL");
    expect(calls[1]?.params).toEqual([TASK_ID]);
  });

  test("unarchiving clears the stamp", async () => {
    const { pool, calls } = poolReturning({ created_by: USER_ID, team_id: null, project_id: null });
    const response = await createTaskArchiveRoutes(pool as never).unarchive(
      new Request(`http://x/tasks/${TASK_ID}/archive`, { method: "DELETE" }),
      TASK_ID,
      ctx,
    );
    expect(response.status).toBe(204);
    expect(calls[1]?.sql).toContain("SET archived_at = NULL");
  });

  test("a person's task goes to the two-sided human archive, and nothing writes the plain stamp", async () => {
    for (const archived of [true, false]) {
      const { pool, calls } = poolReturning({ created_by: USER_ID, team_id: null, project_id: null });
      const human: Array<[string, boolean]> = [];
      const routes = createTaskArchiveRoutes(pool as never, async (_ctx, taskId, flag) => {
        human.push([taskId, flag]);
        return true;
      });
      const req = new Request(`http://x/tasks/${TASK_ID}/archive`, { method: archived ? "POST" : "DELETE" });
      const response = await (archived ? routes.archive : routes.unarchive)(req, TASK_ID, ctx);
      expect(response.status).toBe(204);
      expect(human).toEqual([[TASK_ID, archived]]);
      expect(calls).toHaveLength(1);
    }
  });

  test("an agent's chat, which the human archive declines, keeps the plain stamp", async () => {
    const { pool, calls } = poolReturning({ created_by: USER_ID, team_id: null, project_id: null });
    const response = await createTaskArchiveRoutes(pool as never, async () => false).archive(
      new Request(`http://x/tasks/${TASK_ID}/archive`, { method: "POST" }),
      TASK_ID,
      ctx,
    );
    expect(response.status).toBe(204);
    expect(calls[1]?.sql).toContain("SET archived_at = now()");
  });

  test("refuses a task the caller cannot reach, a missing task and a non-UUID id", async () => {
    const unreachable = poolReturning({ created_by: null, team_id: null, project_id: OTHER_PROJECT_ID });
    await expect(
      createTaskArchiveRoutes(unreachable.pool as never).archive(
        new Request(`http://x/tasks/${TASK_ID}/archive`, { method: "POST" }),
        TASK_ID,
        ctx,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    const missing = poolReturning(null);
    await expect(
      createTaskArchiveRoutes(missing.pool as never).archive(
        new Request(`http://x/tasks/${TASK_ID}/archive`, { method: "POST" }),
        TASK_ID,
        ctx,
      ),
    ).rejects.toBeInstanceOf(NotFoundError);

    const invalid = poolReturning(null);
    await expect(
      createTaskArchiveRoutes(invalid.pool as never).archive(
        new Request("http://x/tasks/nope/archive", { method: "POST" }),
        "nope",
        ctx,
      ),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test("registers both directions as authenticated routes on one path", () => {
    const handler = () => new Response(null, { status: 204 });
    const entries = buildServerRouteEntries({ wrappedArchiveTask: handler, wrappedUnarchiveTask: handler });
    expect(entries.find((entry) => entry && entry.id === "tasks.archive")).toMatchObject({
      method: "POST",
      access: "auth",
    });
    expect(entries.find((entry) => entry && entry.id === "tasks.archive.clear")).toMatchObject({
      method: "DELETE",
      access: "auth",
    });
  });
  test("a view-only project collaborator cannot archive a shared chat", async () => {
    // The project row makes the seed project-scoped, and the collaborator lookup
    // returns a viewer: `authorizeTaskAccess` must reject it under "edit".
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes("FROM tasks t")) {
          return { rows: [{ created_by: null, team_id: null, project_id: OTHER_PROJECT_ID }], rowCount: 1 };
        }
        // Any collaboration lookup answers "viewer" — never an editor.
        return { rows: [{ role: "viewer", status: "active", created_by: null, team_id: null }], rowCount: 1 };
      },
    };

    await expect(
      createTaskArchiveRoutes(pool as never).archive(
        new Request(`http://x/tasks/${TASK_ID}/archive`, { method: "POST" }),
        TASK_ID,
        ctx,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls.some((call) => call.sql.includes("SET archived_at"))).toBe(false);
  });
});

describe("archived chats stay out of every chat read surface", () => {
  function recordingPool() {
    const calls: string[] = [];
    return {
      calls,
      pool: {
        query: async (sql: string) => {
          calls.push(sql);
          return { rows: [], rowCount: 0 };
        },
      },
    };
  }

  test("the task list hides archived chats unless the caller opts in", async () => {
    const { pool, calls } = recordingPool();
    const store = createTaskStore(pool as never);

    await store.list({ createdBy: USER_ID });
    expect(calls.some((sql) => sql.includes("t.archived_at IS NULL"))).toBe(true);

    calls.length = 0;
    await store.list({ createdBy: USER_ID, includeArchived: true });
    expect(calls.some((sql) => sql.includes("t.archived_at IS NULL"))).toBe(false);
  });

  test("a project's chat rails and sidebar search both filter archived chats", async () => {
    for (const call of [
      (routes: ReturnType<typeof createSidebarNavigationRoutes>) =>
        routes.listProjectChats(new Request(`http://x/sidebar-navigation/projects/${OTHER_PROJECT_ID}/chats`), ctx),
      (routes: ReturnType<typeof createSidebarNavigationRoutes>) =>
        routes.search(new Request("http://x/sidebar-navigation/search?q=deck"), ctx),
    ]) {
      const { pool, calls } = recordingPool();
      await call(createSidebarNavigationRoutes(pool as never));
      expect(calls.some((sql) => sql.includes("t.archived_at IS NULL"))).toBe(true);
    }
  });
});
