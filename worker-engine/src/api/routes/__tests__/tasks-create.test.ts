import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createTasksHandlers, deriveTaskCreateId } from "../tasks.ts";

function auth(): AuthContext {
  return {
    userId: "user-1",
    email: "user@example.com",
    name: "User One",
    userRole: "user",
    sessionToken: "session-token",
    teamId: "team-1",
    teamName: "Team One",
    teamRole: "member",
  };
}

function createCreateHarness(existing?: { created_by: string; project_id: string | null }) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const createdIds: string[] = [];
  const taskStore = {
    createForRequest: async (input: { id: string; title?: string | null }) => {
      createdIds.push(input.id);
      return {
        task: {
          id: input.id,
          title: input.title ?? null,
          status: "draft",
          brief: null,
          created_by: existing?.created_by ?? "user-1",
          project_id: existing?.project_id ?? null,
          createdAt: new Date().toISOString(),
        },
        replayed: existing !== undefined,
      };
    },
  };
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      return { rows: [] };
    },
  };
  const handlers = createTasksHandlers(taskStore as never, pool as never);
  return { queries, handlers, createdIds };
}

function postTask(body: unknown, idempotencyKey?: string): Request {
  return new Request("http://localhost/tasks", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}) },
    body: JSON.stringify(body),
  });
}

describe("POST /tasks — single-writer for task_messages.user", () => {
  test("creates a task from brief without role parameter", async () => {
    const { handlers } = createCreateHarness();

    const res = await handlers.handleCreateTask(postTask({ brief: "explain this project" }), auth());

    expect(res.status).toBe(201);
    const body = (await res.json()) as { brief?: string };
    expect(body.brief).toBe("explain this project");
  });

  test("does NOT INSERT INTO task_messages even when brief is present", async () => {
    // Regression: prior behavior dual-wrote the brief here AND in
    // POST /brief-chat (the UI dispatches intake right after createTask),
    // producing duplicated first user messages. brief-chat is now the
    // single writer. See worker-engine/src/api/routes/tasks.ts comment.
    const { queries, handlers } = createCreateHarness();

    const res = await handlers.handleCreateTask(postTask({ brief: "make me a landing page", role: "agentic" }), auth());

    expect(res.status).toBe(201);
    const body = (await res.json()) as { brief?: string };
    expect(body.brief).toBe("make me a landing page");

    const inserts = queries.filter((q) => q.sql.includes("INSERT INTO task_messages"));
    expect(inserts).toEqual([]);
  });

  test("does not echo brief on response when payload brief is whitespace-only", async () => {
    const { queries, handlers } = createCreateHarness();

    const res = await handlers.handleCreateTask(postTask({ brief: "  ", role: "agentic" }), auth());

    expect(res.status).toBe(201);
    const body = (await res.json()) as { brief?: string | null };
    expect(body.brief ?? null).toBeNull();
    const inserts = queries.filter((q) => q.sql.includes("INSERT INTO task_messages"));
    expect(inserts).toEqual([]);
  });
});

describe("POST /tasks — one draft per submit attempt", () => {
  test("the same Idempotency-Key always targets the same task id", async () => {
    const { handlers, createdIds } = createCreateHarness();

    await handlers.handleCreateTask(postTask({ brief: "a" }, "submit-1"), auth());
    await handlers.handleCreateTask(postTask({ brief: "a" }, "submit-1"), auth());
    await handlers.handleCreateTask(postTask({ brief: "a" }, "submit-2"), auth());

    expect(createdIds[0]).toBe(deriveTaskCreateId("user-1", "submit-1"));
    expect(createdIds[1]).toBe(createdIds[0]);
    expect(createdIds[2]).not.toBe(createdIds[0]);
  });

  test("the derived id is a UUID scoped to the caller", () => {
    const id = deriveTaskCreateId("user-1", "k");
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(deriveTaskCreateId("user-2", "k")).not.toBe(id);
  });

  test("a request without a key still gets a fresh random id", async () => {
    const { handlers, createdIds } = createCreateHarness();

    await handlers.handleCreateTask(postTask({ brief: "a" }), auth());
    await handlers.handleCreateTask(postTask({ brief: "a" }), auth());

    expect(createdIds[0]).not.toBe(createdIds[1]);
  });

  test("a replayed key that belongs to another project is a conflict, not a silent reuse", async () => {
    const { handlers } = createCreateHarness({ created_by: "user-1", project_id: "other-project" });

    await expect(handlers.handleCreateTask(postTask({ brief: "a" }, "submit-1"), auth())).rejects.toMatchObject({
      statusCode: 409,
    });
  });
});
