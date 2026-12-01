import { describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import { addCollaborator, seedChat, seedConnection } from "@/apps/__tests__/apps-fixtures.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import { createAppsScopesHandlers } from "../apps-scopes.ts";

const DB_REACHABLE = await isDbReachable();

const ctx = (userId: string, teamId: string): AuthContext => ({
  userId,
  email: `${userId}@test.local`,
  name: "Tester",
  userRole: "user",
  sessionToken: "test",
  teamId,
  teamName: "Apps",
  teamRole: "member",
});

const put = (body: unknown) =>
  new Request("http://test/apps/scopes", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

describe.skipIf(!DB_REACHABLE)("app scope routes", () => {
  test("an editor can upsert one project or team scope for their own connection", async () => {
    const pool = await getTestPool();
    const chat = await seedChat(pool);
    const connection = await seedConnection(pool, chat.ownerId, "notion");
    const handlers = createAppsScopesHandlers({ pool });
    const project = await handlers.put(
      put({ toolkit: "notion", scope_type: "project", scope_id: chat.projectId }),
      ctx(chat.ownerId, chat.teamId),
    );
    expect(project.status).toBe(200);
    const team = await handlers.put(
      put({ toolkit: "notion", scope_type: "team", scope_id: chat.teamId }),
      ctx(chat.ownerId, chat.teamId),
    );
    expect(team.status).toBe(200);
    const rows = await pool.query<{ connection_id: string; scope_type: string; scope_id: string }>(
      `SELECT connection_id::text, scope_type, scope_id::text FROM user_app_scopes WHERE user_id = $1`,
      [chat.ownerId],
    );
    expect(rows.rows).toEqual([{ connection_id: connection.id, scope_type: "team", scope_id: chat.teamId }]);
  });

  test("a project viewer gets 404 and a non-member cannot set another team's scope", async () => {
    const pool = await getTestPool();
    const chat = await seedChat(pool);
    const viewer = await addCollaborator(pool, chat);
    await pool.query(`UPDATE project_collaborators SET role = 'viewer' WHERE project_id = $1 AND user_id = $2`, [
      chat.projectId,
      viewer,
    ]);
    await seedConnection(pool, viewer, "notion");
    const handlers = createAppsScopesHandlers({ pool });
    await expect(
      handlers.put(
        put({ toolkit: "notion", scope_type: "project", scope_id: chat.projectId }),
        ctx(viewer, chat.teamId),
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      handlers.put(
        put({ toolkit: "notion", scope_type: "team", scope_id: crypto.randomUUID() }),
        ctx(viewer, chat.teamId),
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});
