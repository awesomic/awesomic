/**
 * Folders routes — parent-filter parser unit tests.
 *
 * Full HTTP + DB integration is covered by the server-wiring suite.
 * This file locks in the Codex /review (2026-04-22) fix: absent
 * `parent_folder_id` returns the whole project tree; only an explicit
 * "null"/empty string asks for root-only.
 */

import { describe, expect, test } from "bun:test";
import { createFoldersRoutes, resolveFolderParentFilter, validateFolderName } from "../folders.ts";

describe("resolveFolderParentFilter", () => {
  test("absent param → no WHERE fragment (whole-tree hydration)", () => {
    expect(resolveFolderParentFilter(null)).toEqual({ where: "", boundParam: null });
  });

  test("empty string → explicit root-only filter", () => {
    expect(resolveFolderParentFilter("")).toEqual({
      where: " AND parent_folder_id IS NULL",
      boundParam: null,
    });
  });

  test('literal "null" (case-insensitive) → explicit root-only filter', () => {
    expect(resolveFolderParentFilter("null").where).toBe(" AND parent_folder_id IS NULL");
    expect(resolveFolderParentFilter("NULL").where).toBe(" AND parent_folder_id IS NULL");
  });

  test("UUID → bound filter with $N placeholder", () => {
    const uuid = "11111111-2222-3333-4444-555555555555";
    expect(resolveFolderParentFilter(uuid)).toEqual({
      where: " AND parent_folder_id = $N",
      boundParam: uuid,
    });
  });

  test("non-UUID string is rejected (preserves prior IDOR guard)", () => {
    expect(() => resolveFolderParentFilter("not-a-uuid")).toThrow(/UUID/);
    expect(() => resolveFolderParentFilter("../../../etc")).toThrow(/UUID/);
  });
});

describe("validateFolderName", () => {
  test("refuses a name no chat could project onto its computer", () => {
    for (const name of ["a\\b", "a/b", ".", ".."]) expect(() => validateFolderName(name)).toThrow(/must not be/);
    expect(validateFolderName("  Brand assets ")).toBe("Brand assets");
  });
});

describe("folder routes for a cross-team collaborator", () => {
  const folderId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const projectId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const ctx = {
    userId: "collab-1",
    email: "talent@example.com",
    name: "Talent",
    userRole: "user" as const,
    sessionToken: "token",
    teamId: "talent-team",
    teamName: "Talent team",
    teamRole: "owner" as const,
  };

  test("delete resolves the folder's project without the caller's team and reaches the mutation", async () => {
    const resolverParams: unknown[][] = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes("FROM project_folders")) {
          resolverParams.push(params);
          return { rows: [{ project_id: projectId }] };
        }
        if (sql.includes("FROM projects")) {
          return {
            rows: [
              {
                id: projectId,
                team_id: "client-team",
                status: "active",
                visibility: "private",
                default_access: "view",
                created_by: "client-owner",
              },
            ],
          };
        }
        if (sql.includes("FROM project_collaborators")) return { rows: [{ role: "editor" }] };
        // The cross-team collaborator still belongs to the project's team.
        if (sql.includes("AS has_project_team_membership")) {
          return { rows: [{ has_project_team_membership: true, has_task_as_creator: false }] };
        }
        if (sql.includes("FROM tasks")) return { rows: [{ exists: false }] };
        throw new Error(`unexpected query: ${sql}`);
      },
      connect: async () => {
        throw new Error("mutation fence reached");
      },
    };
    const routes = createFoldersRoutes(pool as never);

    await expect(
      routes.deleteFolder(new Request(`http://localhost/folders/${folderId}`, { method: "DELETE" }), ctx),
    ).rejects.toThrow("mutation fence reached");
    expect(resolverParams).toEqual([[folderId]]);
  });
});
