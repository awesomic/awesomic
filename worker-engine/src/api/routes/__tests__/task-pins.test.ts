import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/index.ts";
import { loadPinnedTaskIds } from "@/tasks/chat-pins.ts";
import { createServer } from "../../server.ts";
import { buildServerRouteEntries } from "../../server-route-entries.ts";
import { createTaskPinRoutes, parseTaskPinInput } from "../task-pins.ts";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const TASK_ID = "22222222-2222-4222-8222-222222222222";
const ctx: AuthContext = {
  userId: USER_ID,
  email: "pinner@example.test",
  name: "Pinner",
  userRole: "user",
  sessionToken: "private-test-token",
  teamId: null,
  teamName: null,
  teamRole: null,
};

function pinRequest(body: unknown): Request {
  return new Request(`http://test/tasks/${TASK_ID}/pin`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function ownTaskPool(calls: Array<{ sql: string; params: unknown[] }>) {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT created_by")) {
        return { rows: [{ created_by: USER_ID, team_id: null, project_id: null }] };
      }
      return { rows: [] };
    },
  };
}

describe("chat pin boundary", () => {
  test("accepts exactly one boolean field", () => {
    expect(parseTaskPinInput({ pinned: true })).toEqual({ pinned: true });
    expect(parseTaskPinInput({ pinned: false })).toEqual({ pinned: false });
    for (const invalid of [{}, { pinned: "true" }, { pinned: true, user_id: USER_ID }, [], null]) {
      expect(() => parseTaskPinInput(invalid)).toThrow(ValidationError);
    }
  });

  test("stars the chat for the authenticated caller only", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const response = await createTaskPinRoutes(ownTaskPool(calls) as never).update(
      pinRequest({ pinned: true }),
      TASK_ID,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ pinned: true });
    expect(calls[1]?.sql).toContain("INSERT INTO chat_pins");
    expect(calls[1]?.sql).toContain("ON CONFLICT (user_id, task_id) DO NOTHING");
    expect(calls[1]?.params).toEqual([USER_ID, TASK_ID]);
  });

  test("unstarring deletes only the caller's own star", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const response = await createTaskPinRoutes(ownTaskPool(calls) as never).update(
      pinRequest({ pinned: false }),
      TASK_ID,
      ctx,
    );
    expect(await response.json()).toEqual({ pinned: false });
    expect(calls[1]?.sql).toContain("DELETE FROM chat_pins WHERE user_id = $1 AND task_id = $2");
    expect(calls[1]?.params).toEqual([USER_ID, TASK_ID]);
  });

  test("refuses a chat the caller cannot see and writes nothing", async () => {
    const queries: string[] = [];
    const pool = {
      query: async (sql: string) => {
        queries.push(sql);
        return { rows: [{ created_by: "other-user", team_id: "other-team", project_id: null }] };
      },
    };
    await expect(
      createTaskPinRoutes(pool as never).update(pinRequest({ pinned: true }), TASK_ID, ctx),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(queries.some((sql) => sql.includes("chat_pins"))).toBe(false);
  });

  test("answers not found for a missing chat", async () => {
    const pool = { query: async () => ({ rows: [] }) };
    await expect(
      createTaskPinRoutes(pool as never).update(pinRequest({ pinned: true }), TASK_ID, ctx),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  test("reads stars for the given person and chats, skipping the query when there are none", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return { rows: [{ task_id: TASK_ID }] };
      },
    };
    expect(await loadPinnedTaskIds(pool as never, [], USER_ID)).toEqual(new Set());
    expect(calls).toHaveLength(0);
    expect(await loadPinnedTaskIds(pool as never, [TASK_ID, TASK_ID], USER_ID)).toEqual(new Set([TASK_ID]));
    expect(calls[0]?.params).toEqual([USER_ID, [TASK_ID]]);
  });

  test("mounts exact authenticated PUT and rejects unauthenticated or lookalike routes", async () => {
    const queries: string[] = [];
    const pool = {
      query: async <T>(sql: string) => {
        queries.push(sql);
        if (sql.includes("FROM sessions s")) {
          return {
            rows: [
              {
                user_id: USER_ID,
                email: "pinner@example.test",
                name: "Pinner",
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
        body: method === "PUT" ? JSON.stringify({ pinned: true }) : undefined,
      });
    try {
      expect((await server.server.fetch(request(`/tasks/${TASK_ID}/pin`))).status).toBe(200);
      expect((await server.server.fetch(request(`/tasks/${TASK_ID}/pin`, "PUT", false))).status).toBe(401);
      expect((await server.server.fetch(request(`/tasks/${TASK_ID}/pin`, "GET"))).status).toBe(404);
      expect((await server.server.fetch(request(`/tasks/${TASK_ID}/pin/nested`))).status).toBe(404);
      expect(queries.some((sql) => sql.includes("INSERT INTO chat_pins"))).toBe(true);
    } finally {
      await server.stop();
    }
  });

  test("is registered as one exact authenticated PUT route", () => {
    const handler = () => new Response(null, { status: 200 });
    const entry = buildServerRouteEntries({ wrappedUpdateTaskPin: handler }).find(
      (candidate) => candidate !== false && candidate != null && candidate.id === "tasks.pin",
    );
    expect(entry).toMatchObject({ method: "PUT", path: "/tasks/:taskId(uuid)/pin", access: "auth", handler });
  });
});
