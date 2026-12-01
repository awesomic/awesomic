import { describe, expect, test } from "bun:test";
import type { Project } from "../../api/projects";
import { type ProjectListMutation, reconcileProjectList } from "../reconcile-project-list";

function project(id: string, name: string, updatedAt = "2026-08-30T10:00:00.000Z"): Project {
  return {
    id,
    teamId: "team-1",
    name,
    slug: name.toLowerCase().replaceAll(" ", "-"),
    description: null,
    visibility: "team",
    defaultAccess: "edit",
    kind: "standard",
    status: "active",
    coverImagePath: null,
    workspaceModelEnabled: false,
    createdBy: "user-1",
    createdByName: "User",
    createdAt: "2026-08-30T09:00:00.000Z",
    updatedAt,
    archivedAt: null,
    currentUserRole: "owner",
    currentUserCanEdit: true,
    isFavorite: false,
    collaborators: [],
  };
}

describe("reconcileProjectList", () => {
  for (const [ordering, requestSnapshot] of [
    ["GET before mutation", {}],
    ["mutation before GET", { created: 1, updated: 2, deleted: 3 }],
  ] as const) {
    test(`preserves create, update, and delete for ${ordering}`, () => {
      const created = project("created", "Created", "2026-08-30T11:00:00.000Z");
      const updated = project("updated", "New name", "2026-08-30T11:00:00.000Z");
      const staleUpdated = project("updated", "Old name", "2026-08-30T10:00:00.000Z");
      const staleDeleted = project("deleted", "Delete me");
      const mutations: Record<string, ProjectListMutation> = {
        created: { generation: 1, kind: "upsert", phase: "committed", project: created },
        updated: { generation: 2, kind: "upsert", phase: "committed", project: updated },
        deleted: { generation: 3, kind: "delete", phase: "committed" },
      };

      const result = reconcileProjectList([staleUpdated, staleDeleted], mutations, requestSnapshot);

      expect(result.projects.map(({ id, name }) => ({ id, name }))).toEqual([
        { id: "created", name: "Created" },
        { id: "updated", name: "New name" },
      ]);
      expect(result.acknowledgedMutationIds).toEqual([]);
    });
  }

  test("acknowledges committed writes only from a causally newer response", () => {
    const created = project("created", "Created", "2026-08-30T11:00:00.000Z");
    const updated = project("updated", "New name", "2026-08-30T11:00:00.000Z");
    const mutations: Record<string, ProjectListMutation> = {
      created: { generation: 1, kind: "upsert", phase: "committed", project: created },
      updated: { generation: 2, kind: "upsert", phase: "committed", project: updated },
      deleted: { generation: 3, kind: "delete", phase: "committed" },
    };

    const result = reconcileProjectList([created, updated], mutations, { created: 1, updated: 2, deleted: 3 });

    expect(result.projects).toEqual([created, updated]);
    expect(result.acknowledgedMutationIds.sort()).toEqual(["created", "deleted", "updated"]);
  });

  test("keeps server-authoritative absence when no local mutation protects the id", () => {
    expect(reconcileProjectList([], {}, {}).projects).toEqual([]);
  });
});
