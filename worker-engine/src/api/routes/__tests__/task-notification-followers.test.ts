import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { ForbiddenError, ValidationError } from "@/shared/index.ts";
import { createServer } from "../../server.ts";
import { buildServerRouteEntries } from "../../server-route-entries.ts";
import { createTaskNotificationFollowerRoutes, parseTaskFollowingInput } from "../task-notification-followers.ts";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const TASK_ID = "22222222-2222-4222-8222-222222222222";
const ctx: AuthContext = {
  userId: USER_ID,
  email: "follower@example.test",
  name: "Follower",
  userRole: "user",
  sessionToken: "private-test-token",
  teamId: null,
  teamName: null,
  teamRole: null,
};

describe("task notification follower boundary", () => {
  test("accepts exactly one boolean field", () => {
    expect(parseTaskFollowingInput({ following: true })).toEqual({ following: true });
    for (const invalid of [{}, { following: "true" }, { following: false, user_id: USER_ID }, [], null]) {
      expect(() => parseTaskFollowingInput(invalid)).toThrow(ValidationError);
    }
  });

  test("derives the user from auth and persists a durable explicit override", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.startsWith("SELECT created_by")) {
          return { rows: [{ created_by: USER_ID, team_id: null, project_id: null }] };
        }
        return { rows: [] };
      },
    };
    const response = await createTaskNotificationFollowerRoutes(pool as never).update(
      new Request(`http://test/tasks/${TASK_ID}/notification-follow`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ following: false }),
      }),
      TASK_ID,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ following: false });
    expect(calls[1]?.params).toEqual([USER_ID, TASK_ID, false]);
    expect(calls[1]?.sql).toContain("source = 'explicit'");
    expect(calls[1]?.sql).not.toContain("created_by");
  });

  test("requires current task access and performs no preference write after access is revoked", async () => {
    const queries: string[] = [];
    const pool = {
      query: async (sql: string) => {
        queries.push(sql);
        return { rows: [{ created_by: "other-user", team_id: "other-team", project_id: null }] };
      },
    };
    await expect(
      createTaskNotificationFollowerRoutes(pool as never).update(
        new Request(`http://test/tasks/${TASK_ID}/notification-follow`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ following: true }),
        }),
        TASK_ID,
        ctx,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(queries.some((sql) => sql.includes("INSERT INTO task_notification_followers"))).toBe(false);
  });

  test("mounts exact authenticated PUT and rejects unauthenticated or lookalike routes even when global auth is optional", async () => {
    const queries: string[] = [];
    const pool = {
      query: async <T>(sql: string) => {
        queries.push(sql);
        if (sql.includes("FROM sessions s")) {
          return {
            rows: [
              {
                user_id: USER_ID,
                email: "follower@example.test",
                name: "Follower",
                user_role: "user",
                avatar_url: null,
                team_id: null,
                team_name: null,
                team_role: null,
              },
            ] as T[],
          };
        }
        if (sql.startsWith("SELECT created_by")) {
          return { rows: [{ created_by: USER_ID, team_id: null, project_id: null }] as T[] };
        }
        return { rows: [] as T[] };
      },
    };
    const server = createServer({
      pool: pool as never,
      redis: {} as never,
      eventBus: { emit: async () => {}, subscribe: () => () => {}, shutdown: async () => {} } as never,
      eventStore: { append: async () => {}, getEvents: async () => [] } as never,
      port: 0,
      requireAuth: false,
    });
    const request = (path: string, method = "PUT", auth = true) =>
      new Request(`http://test${path}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(auth ? { Authorization: "Bearer private-test-token" } : {}),
        },
        body: method === "PUT" ? JSON.stringify({ following: true }) : undefined,
      });
    try {
      expect((await server.server.fetch(request(`/tasks/${TASK_ID}/notification-follow`))).status).toBe(200);
      expect((await server.server.fetch(request(`/tasks/${TASK_ID}/notification-follow`, "PUT", false))).status).toBe(
        401,
      );
      expect((await server.server.fetch(request(`/tasks/${TASK_ID}/notification-follow`, "GET"))).status).toBe(404);
      expect((await server.server.fetch(request(`/tasks/${TASK_ID}/notification-follow/nested`))).status).toBe(404);
      expect(queries.some((sql) => sql.includes("INSERT INTO task_notification_followers"))).toBe(true);
    } finally {
      await server.stop();
    }
  });

  test("is registered as one exact authenticated PUT route", () => {
    const handler = () => new Response(null, { status: 200 });
    const entry = buildServerRouteEntries({ wrappedUpdateTaskNotificationFollow: handler }).find(
      (candidate) => candidate !== false && candidate != null && candidate.id === "tasks.notification-follow",
    );
    expect(entry).toMatchObject({
      method: "PUT",
      path: "/tasks/:taskId(uuid)/notification-follow",
      access: "auth",
      handler,
    });
  });
});
