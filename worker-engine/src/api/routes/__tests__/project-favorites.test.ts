import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { NotFoundError, ValidationError } from "@/shared/index.ts";
import {
  createProjectFavoriteRoutes,
  PROJECT_FAVORITES_IMPORT_MAX_IDS,
  parseFavoriteImportBody,
} from "../project-favorites.ts";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_USER_ID = "22222222-2222-4222-8222-222222222222";
const TEAM_ID = "33333333-3333-4333-8333-333333333333";
const PROJECT_ID = "44444444-4444-4444-8444-444444444444";

const authCtx: AuthContext = {
  userId: USER_ID,
  email: "favorite@test.local",
  name: "Favorite User",
  userRole: "user",
  sessionToken: "token",
  teamId: TEAM_ID,
  teamName: "Team",
  teamRole: "member",
};

function scriptedPool({ clientRows = [], poolRows = [] }: { clientRows?: unknown[][]; poolRows?: unknown[][] }) {
  const clientCalls: Array<{ sql: string; params: unknown[] }> = [];
  const poolCalls: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      clientCalls.push({ sql, params });
      return { rows: clientRows.shift() ?? [] };
    },
    release: () => undefined,
  };
  return {
    clientCalls,
    poolCalls,
    pool: {
      connect: async () => client,
      query: async (sql: string, params: unknown[] = []) => {
        poolCalls.push({ sql, params });
        return { rows: poolRows.shift() ?? [] };
      },
    },
  };
}

function permissionRow(projectId: string, overrides: Record<string, unknown> = {}) {
  return {
    project_id: projectId,
    team_id: TEAM_ID,
    status: "active",
    visibility: "team",
    default_access: "view",
    created_by: OTHER_USER_ID,
    collaborator_role: null,
    has_project_team_membership: true,
    has_task_as_creator: false,
    viewer_scope: "team",
    ...overrides,
  };
}

describe("project favorite import validation", () => {
  test("deduplicates valid UUIDs without changing order", () => {
    expect(parseFavoriteImportBody({ project_ids: [PROJECT_ID, PROJECT_ID, OTHER_USER_ID] })).toEqual([
      PROJECT_ID,
      OTHER_USER_ID,
    ]);
  });

  test("rejects malformed, oversized, and open payloads", () => {
    expect(() => parseFavoriteImportBody(null)).toThrow(ValidationError);
    expect(() => parseFavoriteImportBody({ project_ids: ["not-a-uuid"] })).toThrow(ValidationError);
    expect(() => parseFavoriteImportBody({ project_ids: [], unexpected: true })).toThrow(ValidationError);
    expect(() =>
      parseFavoriteImportBody({
        project_ids: Array.from({ length: PROJECT_FAVORITES_IMPORT_MAX_IDS + 1 }, () => PROJECT_ID),
      }),
    ).toThrow(ValidationError);
  });
});

describe("project favorite routes", () => {
  test("empty import is read-only and never claims the marker", async () => {
    const h = scriptedPool({ poolRows: [[{ exists: false }], [permissionRow(PROJECT_ID)]] });
    const routes = createProjectFavoriteRoutes(h.pool as never);
    const res = await routes.importFavorites(
      new Request("http://x/project-favorites/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project_ids: [] }),
      }),
      authCtx,
    );

    expect(await res.json()).toEqual({ favorite_project_ids: [PROJECT_ID], import_claimed: false });
    expect(h.poolCalls.every((call) => !call.sql.includes("INSERT INTO project_favorite_imports"))).toBe(true);
  });

  test("first non-empty import atomically claims, filters, and returns canonical state", async () => {
    const h = scriptedPool({
      clientRows: [
        [],
        [
          permissionRow(PROJECT_ID),
          permissionRow(OTHER_USER_ID, {
            visibility: "private",
            has_task_as_creator: true,
          }),
        ],
        [{ user_id: USER_ID }],
        [],
        [permissionRow(PROJECT_ID)],
        [],
      ],
    });
    const routes = createProjectFavoriteRoutes(h.pool as never);
    const res = await routes.importFavorites(
      new Request("http://x/project-favorites/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project_ids: [PROJECT_ID, OTHER_USER_ID] }),
      }),
      authCtx,
    );

    expect(await res.json()).toEqual({ favorite_project_ids: [PROJECT_ID], import_claimed: true });
    expect(h.clientCalls.map((call) => call.sql.trim())).toEqual(expect.arrayContaining(["BEGIN", "COMMIT"]));
    expect(h.clientCalls.some((call) => call.sql.includes("ON CONFLICT (user_id) DO NOTHING"))).toBe(true);
    const insert = h.clientCalls.find((call) => call.sql.includes("INSERT INTO project_favorites"));
    expect(insert?.params).toEqual([[PROJECT_ID], USER_ID]);
    expect(insert?.sql).toContain("unnest($1::uuid[])");
    expect(
      h.clientCalls.some(
        (call) => call.sql.includes("has_task_as_creator") && call.params[1]?.toString().includes(OTHER_USER_ID),
      ),
    ).toBe(true);
  });

  test("stale replay loses after another writer has claimed the marker", async () => {
    const h = scriptedPool({
      clientRows: [[], [permissionRow(PROJECT_ID)], [], [permissionRow(OTHER_USER_ID)], []],
    });
    const routes = createProjectFavoriteRoutes(h.pool as never);
    const res = await routes.importFavorites(
      new Request("http://x/project-favorites/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project_ids: [PROJECT_ID] }),
      }),
      authCtx,
    );

    expect(await res.json()).toEqual({ favorite_project_ids: [OTHER_USER_ID], import_claimed: true });
    expect(h.clientCalls.filter((call) => call.sql.includes("INSERT INTO project_favorites"))).toHaveLength(0);
  });

  test("inaccessible-only legacy ids do not claim and cannot block a later valid browser", async () => {
    const h = scriptedPool({
      clientRows: [
        [],
        [
          permissionRow(PROJECT_ID, {
            visibility: "private",
            has_task_as_creator: true,
          }),
        ],
        [{ exists: false }],
        [],
        [],
      ],
    });
    const routes = createProjectFavoriteRoutes(h.pool as never);
    const res = await routes.importFavorites(
      new Request("http://x/project-favorites/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project_ids: [PROJECT_ID] }),
      }),
      authCtx,
    );

    expect(await res.json()).toEqual({ favorite_project_ids: [], import_claimed: false });
    expect(h.clientCalls.some((call) => call.sql.includes("INSERT INTO project_favorite_imports"))).toBe(false);
  });

  test("cross-team task creators who still belong to the project's team remain authorized through the canonical access rule", async () => {
    const h = scriptedPool({
      clientRows: [
        [],
        [
          permissionRow(PROJECT_ID, {
            team_id: OTHER_USER_ID,
            visibility: "private",
            has_task_as_creator: true,
          }),
        ],
        [{ user_id: USER_ID }],
        [],
        [permissionRow(PROJECT_ID, { team_id: OTHER_USER_ID, has_task_as_creator: true })],
        [],
      ],
    });
    const routes = createProjectFavoriteRoutes(h.pool as never);
    const res = await routes.importFavorites(
      new Request("http://x/project-favorites/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project_ids: [PROJECT_ID] }),
      }),
      authCtx,
    );

    expect(await res.json()).toEqual({ favorite_project_ids: [PROJECT_ID], import_claimed: true });
    expect(h.clientCalls.find((call) => call.sql.includes("INSERT INTO project_favorites"))?.params).toEqual([
      [PROJECT_ID],
      USER_ID,
    ]);
  });

  test("favorite authorizes before claim and does not reveal inaccessible existence", async () => {
    const h = scriptedPool({
      clientRows: [
        [],
        [
          {
            team_id: TEAM_ID,
            status: "active",
            visibility: "private",
            default_access: "view",
            created_by: OTHER_USER_ID,
          },
        ],
        [],
        [],
      ],
    });
    const routes = createProjectFavoriteRoutes(h.pool as never);

    await expect(
      routes.favoriteProject(new Request(`http://x/projects/${PROJECT_ID}/favorite`, { method: "POST" }), authCtx),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(h.clientCalls.some((call) => call.sql.includes("INSERT INTO project_favorite_imports"))).toBe(false);
    expect(h.clientCalls.some((call) => call.sql.includes("INSERT INTO project_favorites"))).toBe(false);
  });

  test("favorite is idempotent, caller-scoped, and does not touch project activity", async () => {
    const h = scriptedPool({
      clientRows: [
        [],
        [
          {
            team_id: TEAM_ID,
            status: "active",
            visibility: "team",
            default_access: "view",
            created_by: OTHER_USER_ID,
          },
        ],
        [],
        [],
        [],
        [],
      ],
    });
    const routes = createProjectFavoriteRoutes(h.pool as never);
    const res = await routes.favoriteProject(
      new Request(`http://x/projects/${PROJECT_ID}/favorite`, { method: "POST" }),
      authCtx,
    );

    expect(await res.json()).toEqual({ project_id: PROJECT_ID, is_favorite: true });
    const insert = h.clientCalls.find((call) => call.sql.includes("INSERT INTO project_favorites"));
    expect(insert?.params).toEqual([PROJECT_ID, USER_ID]);
    expect(insert?.sql).toContain("ON CONFLICT (project_id, user_id) DO NOTHING");
    const allSql = h.clientCalls.map((call) => call.sql).join("\n");
    expect(allSql).not.toContain("UPDATE projects");
    expect(allSql).not.toContain("project_activity");
  });

  test("unfavorite is non-enumerating, claims the caller marker, and deletes only the caller row", async () => {
    const h = scriptedPool({ clientRows: [[], [], [], []] });
    const routes = createProjectFavoriteRoutes(h.pool as never);
    const res = await routes.unfavoriteProject(
      new Request(`http://x/projects/${PROJECT_ID}/favorite`, { method: "DELETE" }),
      authCtx,
    );

    expect(await res.json()).toEqual({ project_id: PROJECT_ID, is_favorite: false });
    const marker = h.clientCalls.find((call) => call.sql.includes("INSERT INTO project_favorite_imports"));
    expect(marker?.params).toEqual([USER_ID]);
    const deletion = h.clientCalls.find((call) => call.sql.includes("DELETE FROM project_favorites"));
    expect(deletion?.params).toEqual([PROJECT_ID, USER_ID]);
    expect(deletion?.sql).toContain("user_id = $2");
    expect(h.clientCalls.some((call) => call.sql.includes("SELECT") && call.sql.includes("projects p"))).toBe(false);
  });
});
