/**
 * Unit tests for team-based visibility in ownership middleware.
 * Uses a mock PgPool — no database required.
 */

import { describe, expect, test } from "bun:test";
import type { AuthContext } from "../api/middleware/auth.ts";
import { requireCommentOwnerOrAdmin, requireRunAccess } from "../api/middleware/require-owner.ts";

function mockPool(rows: Record<string, unknown>[]) {
  return {
    // The viewer's team group rule: a member in no group.
    query: async (sql: string) =>
      sql.includes("AS viewer_scope")
        ? { rows: [{ role: "member", viewer_scope: "team" }], rowCount: 1 }
        : { rows, rowCount: rows.length },
  } as any;
}

function ctx(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    userId: "user-1",
    email: "test@test.com",
    name: "Test",
    userRole: "user",
    sessionToken: "tok",
    teamId: "team-1",
    teamName: "Team",
    teamRole: "member",
    ...overrides,
  };
}

describe("requireRunAccess", () => {
  test("admin bypasses all checks", async () => {
    const pool = mockPool([{ created_by: "user-other", team_id: "team-other", project_id: null }]);
    await expect(requireRunAccess(pool, "run-1", ctx({ userRole: "admin" }), "edit")).resolves.toBeUndefined();
  });

  test("owner can access their own run from another current team while still a member of its team", async () => {
    // `member` answers the creator's membership check in the run's team.
    const pool = mockPool([{ created_by: "user-1", team_id: "team-other", project_id: null, member: true }]);
    await expect(requireRunAccess(pool, "run-1", ctx(), "view")).resolves.toBeUndefined();
  });

  test("teammate can access run in same team", async () => {
    const pool = mockPool([{ created_by: "user-other", team_id: "team-1", project_id: null }]);
    await expect(requireRunAccess(pool, "run-1", ctx(), "view")).resolves.toBeUndefined();
  });

  test("non-owner non-teammate is rejected", async () => {
    const pool = mockPool([{ created_by: "user-other", team_id: "team-other", project_id: null }]);
    await expect(requireRunAccess(pool, "run-1", ctx(), "view")).rejects.toThrow("You do not have access");
  });

  test("user without team cannot access other user's run", async () => {
    const pool = mockPool([{ created_by: "user-other", team_id: "team-1", project_id: null }]);
    await expect(requireRunAccess(pool, "run-1", ctx({ teamId: null }), "view")).rejects.toThrow(
      "You do not have access",
    );
  });

  test("a teammate without a role on the run's private project is rejected", async () => {
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("FROM projects")) {
          return {
            rows: [
              { team_id: "team-1", status: "active", visibility: "private", default_access: "edit", created_by: null },
            ],
          };
        }
        if (sql.includes("FROM project_collaborators")) return { rows: [] };
        return { rows: [{ created_by: "user-other", team_id: "team-1", project_id: "project-1" }] };
      },
    } as any;
    await expect(requireRunAccess(pool, "run-1", ctx(), "view")).rejects.toThrow("You do not have access");
  });

  test("a viewer of the run's private project may read and comment, but not run the agent", async () => {
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("FROM projects")) {
          return {
            rows: [
              { team_id: "team-1", status: "active", visibility: "private", default_access: "edit", created_by: null },
            ],
          };
        }
        if (sql.includes("FROM project_collaborators")) return { rows: [{ role: "viewer" }] };
        return { rows: [{ created_by: "user-other", team_id: "team-1", project_id: "project-1" }] };
      },
    } as any;
    await expect(requireRunAccess(pool, "run-1", ctx(), "view")).resolves.toBeUndefined();
    await expect(requireRunAccess(pool, "run-1", ctx(), "edit")).rejects.toThrow("You do not have access");
  });

  test("throws NotFoundError for missing run", async () => {
    const pool = mockPool([]);
    await expect(requireRunAccess(pool, "run-missing", ctx(), "view")).rejects.toThrow("Run");
  });
});

describe("requireCommentOwnerOrAdmin", () => {
  test("admin bypasses all checks", async () => {
    const pool = mockPool([]);
    await expect(requireCommentOwnerOrAdmin(pool, "c-1", ctx({ userRole: "admin" }))).resolves.toBeUndefined();
  });

  test("owner can access their own comment", async () => {
    const pool = mockPool([{ created_by: "user-1", team_id: "team-other" }]);
    await expect(requireCommentOwnerOrAdmin(pool, "c-1", ctx())).resolves.toBeUndefined();
  });

  test("teammate can access comment in same team", async () => {
    const pool = mockPool([{ created_by: "user-other", team_id: "team-1" }]);
    await expect(requireCommentOwnerOrAdmin(pool, "c-1", ctx())).resolves.toBeUndefined();
  });

  test("non-owner non-teammate is rejected", async () => {
    const pool = mockPool([{ created_by: "user-other", team_id: "team-other" }]);
    await expect(requireCommentOwnerOrAdmin(pool, "c-1", ctx())).rejects.toThrow("You do not have access");
  });
});
