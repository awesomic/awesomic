import { describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import { addCollaborator, seedChat, seedConnection } from "@/apps/__tests__/apps-fixtures.ts";
import type { PgPool } from "@/db/pool.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import { createConnectedHandler } from "../connected.ts";

const DB_REACHABLE = await isDbReachable();

const ctx = (userId: string, teamId: string, teamRole: AuthContext["teamRole"] = "member"): AuthContext => ({
  userId,
  email: "private@example.test",
  name: "Private owner",
  userRole: "user",
  sessionToken: "test",
  teamId,
  teamName: "Apps",
  teamRole,
});

const TEAM_ID = "11111111-1111-4111-8111-111111111111";

function connectedPool(): PgPool {
  const app = {
    kind: "app",
    id: "app-connection",
    ref: "notion",
    name: "Notion",
    logo_url: null,
    scope_type: "team",
    scope_id: TEAM_ID,
    owner_id: "app-owner",
    owner_name: "App owner",
    mine: true,
    status: "active",
    manage_kind: "app_scope",
    manage_id: "app-scope",
  };
  const mcp = {
    ...app,
    kind: "mcp",
    id: "mcp-binding",
    ref: "figma",
    name: "Figma",
    mine: false,
    manage_kind: "mcp_binding",
    manage_id: "mcp-installation",
  };
  const skill = {
    ...app,
    kind: "skill",
    id: "skill-binding",
    ref: "brand-guidelines",
    name: "Brand guidelines",
    mine: false,
    manage_kind: "skill_binding",
    manage_id: "brand-guidelines",
  };
  return {
    query: async (sql: string, params?: unknown[]) => {
      // The member's team group rule: in no group, so they see the team's connections.
      if (sql.includes("AS viewer_scope")) return { rows: [{ role: "member", viewer_scope: "team" }], rowCount: 1 };
      if (sql.includes("FROM user_app_scopes")) return { rows: [app], rowCount: 1 };
      if (sql.includes("FROM mcp_bindings")) {
        expect(sql).toContain("mb.team_id = $4");
        expect(params?.[3]).toBe(TEAM_ID);
        return { rows: [mcp], rowCount: 1 };
      }
      if (sql.includes("FROM skill_bindings")) {
        expect(sql).toContain("sb.team_id = $4");
        expect(params?.[3]).toBe(TEAM_ID);
        return { rows: [skill], rowCount: 1 };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  } as unknown as PgPool;
}

describe("connected management contract", () => {
  test("a team member manages their personal app scope but not shared bindings", async () => {
    const response = await createConnectedHandler(connectedPool())(
      new Request(`http://test/connected?scope=team&scope_id=${TEAM_ID}`),
      ctx("member", TEAM_ID),
    );
    const body = (await response.json()) as { items: Array<{ kind: string; manage: unknown }> };

    expect(body.items.map((item) => [item.kind, item.manage])).toEqual([
      ["app", { kind: "app_scope", id: "app-scope" }],
      ["mcp", null],
      ["skill", null],
    ]);
  });

  test("a team owner gets the identifiers accepted by each existing remove endpoint", async () => {
    const response = await createConnectedHandler(connectedPool())(
      new Request(`http://test/connected?scope=team&scope_id=${TEAM_ID}`),
      ctx("owner", TEAM_ID, "owner"),
    );
    const body = (await response.json()) as { items: Array<{ manage: unknown }> };

    expect(body.items.map((item) => item.manage)).toEqual([
      { kind: "app_scope", id: "app-scope" },
      { kind: "mcp_binding", id: "mcp-installation" },
      { kind: "skill_binding", id: "brand-guidelines" },
    ]);
  });
});

describe.skipIf(!DB_REACHABLE)("connected read model", () => {
  test("never returns account labels and a project shows only the caller's personal apps", async () => {
    const pool = await getTestPool();
    const chat = await seedChat(pool);
    const teammate = await addCollaborator(pool, chat);
    const ownerConnection = await seedConnection(pool, chat.ownerId, "notion");
    const teammateConnection = await seedConnection(pool, teammate, "gmail");
    for (const [connectionId, userId, toolkit] of [
      [ownerConnection.id, chat.ownerId, "notion"],
      [teammateConnection.id, teammate, "gmail"],
    ]) {
      await pool.query(
        `INSERT INTO user_app_scopes (connection_id, user_id, toolkit, scope_type, scope_id)
         VALUES ($1, $2, $3, 'project', $4)`,
        [connectionId, userId, toolkit, chat.projectId],
      );
    }
    const handler = createConnectedHandler(pool);
    const response = await handler(
      new Request(`http://test/connected?scope=project&scope_id=${chat.projectId}`),
      ctx(teammate, chat.teamId),
    );
    const body = (await response.json()) as { items: Array<Record<string, unknown>> };
    const apps = body.items.filter((item) => item.kind === "app");
    expect(apps.map((item) => item.ref)).toEqual(["gmail"]);
    expect(apps.every((item) => item.mine === true)).toBe(true);
    expect(apps[0]?.manage).toMatchObject({ kind: "app_scope" });
    expect(JSON.stringify(body)).not.toContain("account_label");
    expect(JSON.stringify(body)).not.toContain("private@example.test");
  });

  test("lists a paused personal app as paused so its owner can resume it", async () => {
    const pool = await getTestPool();
    const chat = await seedChat(pool);
    const paused = await seedConnection(pool, chat.ownerId, "notion", { enabled: false });
    await seedConnection(pool, chat.ownerId, "gmail");
    const response = await createConnectedHandler(pool)(
      new Request("http://test/connected?scope=user"),
      ctx(chat.ownerId, chat.teamId),
    );
    const body = (await response.json()) as {
      items: Array<{ kind: string; ref: string; status: string; manage: unknown }>;
    };
    const apps = body.items.filter((item) => item.kind === "app");

    expect(apps.map((item) => [item.ref, item.status])).toEqual([
      ["gmail", "active"],
      ["notion", "paused"],
    ]);
    expect(apps.find((item) => item.ref === "notion")?.manage).toEqual({ kind: "app_connection", id: paused.id });
  });
});
