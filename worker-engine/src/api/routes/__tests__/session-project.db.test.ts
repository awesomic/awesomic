import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, withTx } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { buildServerRouteEntries } from "@/api/server-route-entries.ts";
import type { PgPool } from "@/db/pool.ts";
import { createSessionProjectHandler } from "../session-project.ts";

const DB_AVAILABLE = await isDbReachable();

test("mounts the authenticated session-project GET", () => {
  const handler = () => new Response();
  const entries = buildServerRouteEntries({ v2SessionProjectHandler: handler }).filter(Boolean);
  expect(entries).toContainEqual({
    id: "agent.session-project",
    method: "GET",
    path: "/agent/sessions/:sessionId(uuid)/project",
    access: "auth",
    handler,
  });
});

function ctxFor(userId: string, teamId: string): AuthContext {
  return {
    userId,
    email: `${userId}@test.local`,
    name: "viewer",
    userRole: "user",
    sessionToken: "t",
    teamId,
    teamName: null,
    teamRole: "member",
  };
}

describe.skipIf(!DB_AVAILABLE)("GET /agent/sessions/:id/project (real postgres)", () => {
  test("resolves the project from a session id that differs from its task id, and gates other teams", async () => {
    await withTx(await getTestPool(), async (client) => {
      const teamId = randomUUID();
      const otherTeamId = randomUUID();
      const userId = randomUUID();
      const strangerId = randomUUID();
      const taskId = randomUUID();
      const sessionId = randomUUID();
      const projectId = randomUUID();
      for (const [id, slug] of [
        [teamId, "sp-a"],
        [otherTeamId, "sp-b"],
      ] as const) {
        await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, $2, $3)`, [id, slug, `${slug}-${id}`]);
      }
      for (const [id, team] of [
        [userId, teamId],
        [strangerId, otherTeamId],
      ] as const) {
        await client.query(
          `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'sp', $3)`,
          [id, `${id}@test.local`, team],
        );
      }
      await client.query(`INSERT INTO projects (id, team_id, name, slug) VALUES ($1, $2, 'Share project', $3)`, [
        projectId,
        teamId,
        `sp-${projectId}`,
      ]);
      await client.query(
        `INSERT INTO tasks (id, team_id, created_by, title, project_id) VALUES ($1, $2, $3, 'sp', $4)`,
        [taskId, teamId, userId, projectId],
      );
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, status, cwd_path)
         VALUES ($1, $2, 'claude', 'idle', '/tmp/sp')`,
        [sessionId, taskId],
      );
      const pool = { query: client.query.bind(client) } as unknown as PgPool;
      const handler = createSessionProjectHandler(pool);

      expect(sessionId).not.toBe(taskId);
      const ok = await handler.get(sessionId, ctxFor(userId, teamId));
      expect(await ok.json()).toEqual({ project_id: projectId, project_name: "Share project" });

      // An archived project grants no role, so its chats close to their creator
      // like to everyone else; an admin still resolves it, as not routable.
      await client.query(`UPDATE projects SET status = 'archived' WHERE id = $1`, [projectId]);
      await expect(handler.get(sessionId, ctxFor(userId, teamId))).rejects.toThrow(/access/i);
      const archived = await handler.get(sessionId, { ...ctxFor(strangerId, otherTeamId), userRole: "admin" });
      expect(await archived.json()).toEqual({ project_id: null, project_name: null });

      await expect(handler.get(sessionId, ctxFor(strangerId, otherTeamId))).rejects.toThrow(/access/i);
      await expect(handler.get(randomUUID(), ctxFor(userId, teamId))).rejects.toThrow(/not found/i);
    });
  });
});
