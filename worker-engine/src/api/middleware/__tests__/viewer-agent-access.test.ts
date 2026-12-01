import { describe, expect, test } from "bun:test";
import { createTasksHandlers } from "@/api/routes/tasks.ts";
import type { AuthContext } from "../auth.ts";
import { requireAgentSessionEditor, requireAgentSessionViewer, requireTaskEditor } from "../require-owner.ts";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const TEAM_ID = "44444444-4444-4444-8444-444444444444";
const TASK_ID = "22222222-2222-4222-8222-222222222222";
const SESSION_ID = "55555555-5555-4555-8555-555555555555";
const PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const ctx: AuthContext = {
  userId: USER_ID,
  email: "viewer@test.local",
  name: "Viewer",
  userRole: "user",
  sessionToken: "token",
  teamId: TEAM_ID,
  teamName: "Team",
  teamRole: "member",
};

/** A private project where the actor is only a viewer; the chat is the actor's own. */
const viewerPool = {
  query: async (sql: string) => {
    if (sql.includes("FROM projects")) {
      return {
        rows: [{ team_id: TEAM_ID, status: "active", visibility: "private", default_access: "edit", created_by: null }],
        rowCount: 1,
      };
    }
    if (sql.includes("FROM project_collaborators")) return { rows: [{ role: "viewer" }], rowCount: 1 };
    // The task (or session → task) row the gates load first.
    return { rows: [{ created_by: USER_ID, team_id: TEAM_ID, project_id: PROJECT_ID }], rowCount: 1 };
  },
} as never;

// A chat's agent writes the whole project tree, so running it takes the project
// edit role: a viewer reads their own chat but cannot start one or run its agent.
// Starting a chat has required edit since chats were billed to the project's team.
describe("a project viewer reads chats but does not run agents", () => {
  test("a viewer cannot start a task in the project", async () => {
    const taskStore = {
      createForRequest: async () => ({
        task: { id: TASK_ID, title: "t", status: "draft", createdAt: new Date().toISOString() },
        replayed: false,
      }),
    };
    const handlers = createTasksHandlers(taskStore as never, viewerPool);
    const create = handlers.handleCreateTask(
      new Request("http://localhost/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ brief: "hi", project_id: PROJECT_ID }),
      }),
      ctx,
    );
    await expect(create).rejects.toMatchObject({ statusCode: 403 });
  });

  test("a viewer reads a chat they created but cannot run its agent", async () => {
    await expect(requireAgentSessionViewer(viewerPool, SESSION_ID, ctx)).resolves.toBeUndefined();
    await expect(requireTaskEditor(viewerPool, TASK_ID, ctx)).rejects.toMatchObject({ statusCode: 403 });
    await expect(requireAgentSessionEditor(viewerPool, SESSION_ID, ctx)).rejects.toMatchObject({ statusCode: 403 });
  });
});
