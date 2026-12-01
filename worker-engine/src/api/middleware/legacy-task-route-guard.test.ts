import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import type { AuthContext } from "./auth.ts";
import { guardLegacyTaskRoute } from "./legacy-task-route-guard.ts";

const taskId = "00000000-0000-4000-8000-000000000001";
const actor = { userId: "admin", userRole: "admin", teamId: null, teamRole: null } as AuthContext;
function database(kind: string) {
  return {
    query: async (sql: string) => ({
      rows: sql.includes('AS "projectId"')
        ? [{ id: taskId, kind, projectId: null, teamId: null, createdBy: "other", parentTaskId: taskId }]
        : [],
    }),
  } as unknown as Pick<PgPool, "query">;
}
const legacyPaths = [
  `tasks/${taskId}`,
  `tasks/${taskId}/archive`,
  `tasks/${taskId}/agent-move`,
  `tasks/${taskId}/notes`,
  `tasks/${taskId}/read-receipts`,
  `tasks/${taskId}/notification-followers`,
  `tasks/${taskId}/export`,
  `agent/comments/${taskId}/send-as-message`,
  `comments/${taskId}`,
  `runs/${taskId}/comments`,
  `tasks/${taskId}/comments`,
  `tasks/${taskId}/start`,
  `agent/tasks/${taskId}/session`,
  `agent/tasks/${taskId}/conversation`,
  `agent/sessions/${taskId}/messages`,
  `agent/sessions/${taskId}/questions`,
  `agent/sessions/${taskId}/checkpoints`,
  `agent/sessions/${taskId}/files/a.txt`,
  `agent/sessions/${taskId}/dev-server/start`,
  `agent/sessions/${taskId}/presentation-export`,
];
describe("legacy route kind boundary", () => {
  for (const kind of ["dm", "group_chat", "thread"]) {
    for (const path of legacyPaths) {
      test(`${kind}: an administrator without membership cannot use ${path}`, async () => {
        for (const method of ["GET", "POST", "DELETE"]) {
          const permittedThreadMutation =
            kind === "thread" &&
            method !== "GET" &&
            (new RegExp(`^(?:agent/)?tasks/${taskId}/(?:session|conversation|notification-followers)(?:/|$)`).test(
              path,
            ) ||
              new RegExp(
                `^(?:agent/)?sessions/${taskId}/(?:messages|questions|checkpoints|checkpoint|files|file-shares|cwd|dev-server|artifacts|events|stop|retry|compact|apps)(?:/|$)`,
              ).test(path));
          await expect(
            guardLegacyTaskRoute(database(kind), new Request(`https://app.test/${path}`, { method }), actor),
          ).rejects.toMatchObject({ code: permittedThreadMutation ? "NOT_A_MEMBER" : "NOT_FOUND" });
        }
      });
    }
  }
  test("an active thread member can read its session while legacy archive stays forbidden", async () => {
    const pool = {
      query: async (sql: string) => {
        if (sql.includes('AS "projectId"'))
          return {
            rows: [
              {
                id: taskId,
                kind: "thread",
                projectId: taskId,
                teamId: taskId,
                createdBy: "other",
                parentTaskId: taskId,
              },
            ],
          };
        if (sql.includes("SELECT id,kind,project_id"))
          return {
            rows: [{ id: taskId, kind: "group_chat", project_id: taskId, team_id: taskId, created_by: "other" }],
          };
        if (sql.includes("FROM task_members")) return { rows: [{ present: true }] };
        if (sql.includes("FROM projects"))
          return {
            rows: [
              {
                id: taskId,
                team_id: taskId,
                status: "active",
                visibility: "team",
                default_access: "edit",
                created_by: "other",
              },
            ],
          };
        return { rows: [] };
      },
    } as unknown as Pick<PgPool, "query">;
    await guardLegacyTaskRoute(pool, new Request(`https://app.test/agent/sessions/${taskId}/events`), actor);
    await expect(
      guardLegacyTaskRoute(pool, new Request(`https://app.test/tasks/${taskId}/archive`, { method: "POST" }), actor),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  test("legacy and future board kinds keep their existing authorization path", async () => {
    for (const kind of ["agent", "assigned", "talent"]) {
      await guardLegacyTaskRoute(
        database(kind),
        new Request(`https://app.test/tasks/${taskId}/agent-move`, { method: "POST" }),
        actor,
      );
    }
  });
  test("new chat APIs never pass through legacy restrictions", async () => {
    const pool = {
      query: () => {
        throw new Error("Unexpected query");
      },
    } as unknown as Pick<PgPool, "query">;
    await guardLegacyTaskRoute(
      pool,
      new Request(`https://app.test/chats/${taskId}/messages`, { method: "POST" }),
      actor,
    );
  });
});
