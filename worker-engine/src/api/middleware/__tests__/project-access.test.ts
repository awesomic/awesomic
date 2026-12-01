/**
 * Tests for `withProjectAccess` middleware — unit-scoped (no real DB).
 *
 * We mock the minimum `PgPool.query` surface the middleware calls so these
 * tests run without a Postgres connection. DB-backed integration tests for
 * the full feature-flag + team-scope path live alongside the real routes
 * (T1.A.3 projects.ts + folders.ts), following the teams.test.ts pattern.
 */

import { describe, expect, test } from "bun:test";
import type { AuthContext } from "../auth.ts";
import { createProjectAccessMiddleware, projectIdFromFileId, projectIdFromPath } from "../project-access.ts";

describe("projectIdFromPath", () => {
  test("extracts capture group", () => {
    const pattern = /\/api\/projects\/([^/]+)(?:\/|$)/;
    const resolver = projectIdFromPath(pattern);
    const r = new Request("http://x.example/api/projects/abc-123/files");
    expect(resolver(r, {} as AuthContext)).toBe("abc-123");
  });
  test("returns null on no match", () => {
    const pattern = /\/api\/projects\/([^/]+)(?:\/|$)/;
    const resolver = projectIdFromPath(pattern);
    const r = new Request("http://x.example/unrelated/path");
    expect(resolver(r, {} as AuthContext)).toBe(null);
  });
});

describe("projectIdFromFileId", () => {
  test("resolves the owning project without pre-filtering the caller's current team", async () => {
    const { pool, log } = makeMockPool([{ rows: [{ project_id: "foreign-project" }] }]);
    const resolver = projectIdFromFileId(pool as never, /\/api\/files\/([^/]+)(?:\/|$)/);

    const projectId = await resolver(new Request("http://x/api/files/file-1/stream"), AUTH_CTX);

    expect(projectId).toBe("foreign-project");
    expect(log).toHaveLength(1);
    expect(log[0]?.[0]).not.toContain("p.team_id");
    expect(log[0]?.[0]).toContain("pf.deleted_at IS NULL");
    expect(log[0]?.[1]).toEqual(["file-1"]);
  });

  test("allows restore routes to opt into resolving soft-deleted files", async () => {
    const { pool, log } = makeMockPool([{ rows: [{ project_id: "project" }] }]);
    const resolver = projectIdFromFileId(pool as never, /\/api\/files\/([^/]+)(?:\/|$)/, {
      includeDeleted: true,
    });

    expect(await resolver(new Request("http://x/api/files/file-1/restore"), AUTH_CTX)).toBe("project");
    expect(log[0]?.[0]).not.toContain("pf.deleted_at");
  });
});

// ────────────────────────────────────────────────────────────────────
// Middleware integration — mock pool
// ────────────────────────────────────────────────────────────────────

interface MockRow {
  rows: unknown[];
}
type QueryLog = [string, unknown[]][];

function makeMockPool(responses: MockRow[]): {
  pool: { query: (sql: string, params: unknown[]) => Promise<MockRow> };
  log: QueryLog;
} {
  const log: QueryLog = [];
  let i = 0;
  return {
    pool: {
      query: async (sql: string, params: unknown[]) => {
        log.push([sql, params]);
        const res = responses[i++];
        return res ?? { rows: [] };
      },
    },
    log,
  };
}

const AUTH_CTX: AuthContext = {
  userId: "u1",
  email: "u@x",
  name: "u",
  userRole: "user",
  sessionToken: "s",
  teamId: "team-1",
  teamName: "Team",
  teamRole: "owner",
};

describe("withProjectAccess integration", () => {
  test("happy path — team matches, project active, handler runs with projectId", async () => {
    const { pool } = makeMockPool([
      {
        rows: [
          {
            id: "proj-1",
            team_id: "team-1",
            status: "active",
            visibility: "team",
            default_access: "edit",
            created_by: "u1",
          },
        ],
      },
      { rows: [] },
    ]);
    // biome-ignore lint/suspicious/noExplicitAny: simplified mock pool satisfies the PgPool.query shape we use
    const { withProjectAccess } = createProjectAccessMiddleware(pool as any);
    const handler = async (_req: Request, ctx: { projectId: string; projectTeamId: string }) =>
      new Response(`${ctx.projectId}:${ctx.projectTeamId}`);
    const wrapped = withProjectAccess(() => "proj-1")(handler);
    const res = await wrapped(new Request("http://x/api/projects/proj-1"), AUTH_CTX);
    expect(await res.text()).toBe("proj-1:team-1");
  });

  test("cross-team project → 404 (no existence leak)", async () => {
    const { pool } = makeMockPool([{ rows: [] }]);
    // biome-ignore lint/suspicious/noExplicitAny: mock pool
    const { withProjectAccess } = createProjectAccessMiddleware(pool as any);
    const handler = async () => new Response("should not run");
    const wrapped = withProjectAccess(() => "proj-1")(handler);
    await expect(wrapped(new Request("http://x"), AUTH_CTX)).rejects.toMatchObject({
      name: "NotFoundError",
    });
  });

  test("missing teamId → 404 (cannot address any project)", async () => {
    const { pool } = makeMockPool([]);
    // biome-ignore lint/suspicious/noExplicitAny: mock pool
    const { withProjectAccess } = createProjectAccessMiddleware(pool as any);
    const handler = async () => new Response("should not run");
    const wrapped = withProjectAccess(() => "proj-1")(handler);
    await expect(wrapped(new Request("http://x"), { ...AUTH_CTX, teamId: null })).rejects.toMatchObject({
      name: "NotFoundError",
    });
  });

  test("archived project → 404", async () => {
    // The lookup selects active projects only, so an archived one reads as no row.
    const { pool, log } = makeMockPool([{ rows: [] }]);
    // biome-ignore lint/suspicious/noExplicitAny: mock pool
    const { withProjectAccess } = createProjectAccessMiddleware(pool as any);
    const handler = async () => new Response("should not run");
    const wrapped = withProjectAccess(() => "proj-1")(handler);
    await expect(wrapped(new Request("http://x"), AUTH_CTX)).rejects.toMatchObject({
      name: "NotFoundError",
    });
    expect(log[0]?.[0]).toContain("status = 'active'");
  });

  test("resolver returns null → 404 (malformed URL)", async () => {
    const { pool } = makeMockPool([]);
    // biome-ignore lint/suspicious/noExplicitAny: mock pool
    const { withProjectAccess } = createProjectAccessMiddleware(pool as any);
    const handler = async () => new Response("should not run");
    const wrapped = withProjectAccess(() => null)(handler);
    await expect(wrapped(new Request("http://x"), AUTH_CTX)).rejects.toMatchObject({
      name: "NotFoundError",
    });
  });

  test("private project without direct access → 404", async () => {
    const { pool } = makeMockPool([
      {
        rows: [
          {
            id: "proj-1",
            team_id: "team-1",
            status: "active",
            visibility: "private",
            default_access: "edit",
            created_by: "other-user",
          },
        ],
      },
      { rows: [] },
    ]);
    // biome-ignore lint/suspicious/noExplicitAny: mock pool
    const { withProjectAccess } = createProjectAccessMiddleware(pool as any);
    const handler = async () => new Response("should not run");
    const wrapped = withProjectAccess(() => "proj-1")(handler);
    await expect(wrapped(new Request("http://x"), { ...AUTH_CTX, teamRole: "member" })).rejects.toMatchObject({
      name: "NotFoundError",
    });
  });

  test("discovering a foreign project through a file id does not grant cross-team access", async () => {
    const { pool } = makeMockPool([
      {
        rows: [
          {
            id: "foreign-project",
            team_id: "foreign-team",
            status: "active",
            visibility: "team",
            default_access: "edit",
            created_by: "other-user",
          },
        ],
      },
      { rows: [] },
      { rows: [{ exists: false }] },
    ]);
    // biome-ignore lint/suspicious/noExplicitAny: mock pool
    const { withProjectAccess } = createProjectAccessMiddleware(pool as any);
    const handler = async () => new Response("should not run");
    const wrapped = withProjectAccess(() => "foreign-project")(handler);

    await expect(wrapped(new Request("http://x/files/file-1"), AUTH_CTX)).rejects.toMatchObject({
      name: "NotFoundError",
    });
  });

  test("team viewer can read but not edit", async () => {
    const { pool } = makeMockPool([
      {
        rows: [
          {
            id: "proj-1",
            team_id: "team-1",
            status: "active",
            visibility: "team",
            default_access: "view",
            created_by: "other-user",
          },
        ],
      },
      { rows: [] },
    ]);
    // biome-ignore lint/suspicious/noExplicitAny: mock pool
    const { withProjectAccess } = createProjectAccessMiddleware(pool as any);
    const handler = async () => new Response("read");
    const wrappedRead = withProjectAccess(() => "proj-1")(handler);
    const res = await wrappedRead(new Request("http://x"), { ...AUTH_CTX, teamRole: "member" });
    expect(await res.text()).toBe("read");

    const { pool: editPool } = makeMockPool([
      {
        rows: [
          {
            id: "proj-1",
            team_id: "team-1",
            status: "active",
            visibility: "team",
            default_access: "view",
            created_by: "other-user",
          },
        ],
      },
      { rows: [] },
    ]);
    // biome-ignore lint/suspicious/noExplicitAny: mock pool
    const { withProjectAccess: withProjectAccessEdit } = createProjectAccessMiddleware(editPool as any);
    const wrappedEdit = withProjectAccessEdit(() => "proj-1", "edit")(handler);
    await expect(wrappedEdit(new Request("http://x"), { ...AUTH_CTX, teamRole: "member" })).rejects.toMatchObject({
      name: "NotFoundError",
    });
  });
});
