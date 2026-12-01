import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { ForbiddenError, NotFoundError } from "@/shared/index.ts";
import {
  isTeamAdmin,
  moveInstallationToVersion,
  requireProjectEditorOrAdmin,
  requireProjectReader,
  requireTeamAdmin,
  toBindingResponse,
  upsertMcpBinding,
  upsertMcpPermissionDefaults,
} from "../mcp-installation-ops.ts";

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const INSTALLATION_ID = "33333333-3333-4333-8333-333333333333";
const SERVER_ID = "44444444-4444-4444-8444-444444444444";
const VERSION_ID = "55555555-5555-4555-8555-555555555555";

const adminCtx: AuthContext = {
  userId: USER_ID,
  email: "user@test.local",
  name: "User",
  userRole: "user",
  sessionToken: "token",
  teamId: TEAM_ID,
  teamName: "Team",
  teamRole: "admin",
};
const memberCtx: AuthContext = { ...adminCtx, teamRole: "member" };
const noTeamCtx: AuthContext = { ...adminCtx, teamId: null, teamName: null, teamRole: null };

function recordingPool(rows: unknown[][] = []) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  return {
    calls,
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      return { rows: rows.shift() ?? [] };
    },
  };
}

describe("team admin checks", () => {
  test("owner, admin and app admin pass; a plain member and a teamless caller do not", () => {
    expect(isTeamAdmin(adminCtx)).toBe(true);
    expect(isTeamAdmin({ ...adminCtx, teamRole: "owner" })).toBe(true);
    expect(isTeamAdmin({ ...memberCtx, userRole: "admin" })).toBe(true);
    expect(isTeamAdmin(memberCtx)).toBe(false);
    expect(isTeamAdmin({ ...adminCtx, teamId: null })).toBe(false);

    expect(() => requireTeamAdmin(adminCtx)).not.toThrow();
    expect(() => requireTeamAdmin(memberCtx)).toThrow(ForbiddenError);
    expect(() => requireTeamAdmin(noTeamCtx)).toThrow("belong to a team");
  });
});

describe("project access checks", () => {
  const PROJECT_ID = "66666666-6666-4666-8666-666666666666";
  const project = { id: PROJECT_ID, visibility: "private", default_access: "view", created_by: "someone-else" };

  test("a viewer may read but not edit; a non-collaborator on a private project sees nothing", async () => {
    const asPool = (pool: ReturnType<typeof recordingPool>) => pool as unknown as PgPool;
    const viewer = () => recordingPool([[project], [{ role: "viewer" }]]);
    await expect(requireProjectReader(asPool(viewer()), PROJECT_ID, memberCtx)).resolves.toBeUndefined();
    await expect(requireProjectEditorOrAdmin(asPool(viewer()), PROJECT_ID, memberCtx)).rejects.toThrow(NotFoundError);

    const stranger = recordingPool([[project], []]);
    await expect(requireProjectReader(asPool(stranger), PROJECT_ID, memberCtx)).rejects.toThrow(NotFoundError);
    expect(stranger.calls[0]?.params).toEqual([PROJECT_ID, TEAM_ID, memberCtx.userId]);

    await expect(requireProjectReader(asPool(recordingPool()), PROJECT_ID, noTeamCtx)).rejects.toThrow(NotFoundError);
  });
});

describe("moveInstallationToVersion", () => {
  test("moves the installation and every binding it already has", async () => {
    const pool = recordingPool();

    await moveInstallationToVersion(pool as never, INSTALLATION_ID, VERSION_ID);

    expect(pool.calls).toHaveLength(2);
    expect(pool.calls[0]?.sql).toContain("UPDATE mcp_installations");
    expect(pool.calls[0]?.sql).toContain("health_status = 'healthy', last_checked_at = now()");
    expect(pool.calls[0]?.params).toEqual([INSTALLATION_ID, VERSION_ID]);
    expect(pool.calls[1]?.sql).toContain("UPDATE mcp_bindings SET version_id = $2 WHERE installation_id = $1");
    expect(pool.calls[1]?.params).toEqual([INSTALLATION_ID, VERSION_ID]);
  });
});

describe("upsertMcpBinding", () => {
  test("returns the stored row and reports a write that produced none", async () => {
    const row = {
      id: "66666666-6666-4666-8666-666666666666",
      team_id: TEAM_ID,
      installation_id: INSTALLATION_ID,
      server_id: SERVER_ID,
      version_id: VERSION_ID,
      scope_type: "user" as const,
      scope_id: USER_ID,
      enabled: true,
      priority: 100,
      activation_mode: "available" as const,
      created_at: "2026-09-09T00:00:00Z",
    };
    const input = {
      teamId: TEAM_ID,
      installationId: INSTALLATION_ID,
      serverId: SERVER_ID,
      versionId: VERSION_ID,
      scopeType: "user" as const,
      scopeId: USER_ID,
      activationMode: "available" as const,
      createdBy: USER_ID,
    };
    const pool = recordingPool([[row]]);

    expect(toBindingResponse(await upsertMcpBinding(pool as never, input))).toEqual(row);
    expect(pool.calls[0]?.params).toEqual([
      TEAM_ID,
      INSTALLATION_ID,
      SERVER_ID,
      VERSION_ID,
      "user",
      USER_ID,
      "available",
      USER_ID,
    ]);

    await expect(upsertMcpBinding(recordingPool() as never, input)).rejects.toThrow("Failed to bind Agent Tool");
  });
});

describe("upsertMcpPermissionDefaults", () => {
  test("writes nothing for an empty manifest", async () => {
    const pool = recordingPool();
    await upsertMcpPermissionDefaults(pool as never, "binding", []);
    expect(pool.calls).toHaveLength(0);
  });
});
