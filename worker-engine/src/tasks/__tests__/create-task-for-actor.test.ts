import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { TaskRow } from "@/api/task-db.ts";
import { createTaskForActor } from "../create-task-for-actor.ts";

function taskRow(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: "task-new",
    title: "Chat",
    status: "draft",
    hold_reason: null,
    created_at: new Date("2026-10-07T00:00:00.000Z"),
    updated_at: new Date("2026-10-07T00:00:00.000Z"),
    team_id: "team-1",
    created_by: "user-1",
    project_id: null,
    engine: "classic",
    source: "agent",
    brief: "",
    creator_name: "User One",
    ...overrides,
  };
}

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

const noCreate = async () => {
  throw new Error("create must not be called for an explicit task id");
};

describe("createTaskForActor", () => {
  test("creates a generated-id task through the plain create path", async () => {
    const inputs: unknown[] = [];
    const result = await createTaskForActor(
      {} as never,
      { ctx: auth(), projectId: null, title: "Chat" },
      {
        taskStore: {
          create: async (input) => {
            inputs.push(input);
            return taskRow();
          },
          createForRequest: async () => {
            throw new Error("an implicit id must not use the idempotent path");
          },
        },
      },
    );
    expect(result).toEqual({ taskId: "task-new", created: true, task: taskRow() });
    expect(inputs).toEqual([{ title: "Chat", teamId: "team-1", createdBy: "user-1" }]);
  });

  test("returns an existing task only for the same actor and project", async () => {
    const projectId = "project-1";
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("FROM projects")) {
          return {
            rows: [
              {
                team_id: "team-1",
                status: "active",
                visibility: "private",
                default_access: "none",
                created_by: "user-1",
              },
            ],
          };
        }
        if (sql.includes("FROM project_collaborators")) return { rows: [] };
        throw new Error(`unexpected query: ${sql}`);
      },
    } as never;
    const existing = taskRow({ id: "task-1", project_id: projectId });
    let calls = 0;
    await expect(
      createTaskForActor(
        pool,
        { ctx: auth(), projectId, title: null, taskId: "task-1" },
        {
          taskStore: {
            create: noCreate,
            createForRequest: async () => {
              calls++;
              return { task: existing, replayed: true };
            },
          },
        },
      ),
    ).resolves.toEqual({ taskId: "task-1", created: false, task: existing });
    expect(calls).toBe(1);
  });

  test.each([
    ["another actor", { created_by: "other" }],
    ["another project", { project_id: "project-2" }],
  ])("hides an existing task owned by %s", async (_case, overrides) => {
    const existing = taskRow({ id: "task-1", ...overrides });
    await expect(
      createTaskForActor(
        {} as never,
        { ctx: auth(), projectId: null, title: null, taskId: "task-1" },
        { taskStore: { create: noCreate, createForRequest: async () => ({ task: existing, replayed: true }) } },
      ),
    ).rejects.toMatchObject({ statusCode: 404, code: "NOT_FOUND" });
  });

  test("does not disclose an unauthorized project", async () => {
    const pool = { query: async () => ({ rows: [] }) } as never;
    await expect(createTaskForActor(pool, { ctx: auth(), projectId: "project-1", title: null })).rejects.toMatchObject({
      statusCode: 404,
      code: "NOT_FOUND",
    });
  });

  test("a teamless actor cannot bind a task to a project", async () => {
    await expect(
      createTaskForActor({} as never, {
        ctx: { ...auth(), teamId: null, teamName: null, teamRole: null },
        projectId: "project-1",
        title: null,
      }),
    ).rejects.toMatchObject({ statusCode: 404, code: "NOT_FOUND" });
  });
});
