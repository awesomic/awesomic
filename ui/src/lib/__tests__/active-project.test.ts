import { describe, expect, it } from "bun:test";
import { projectIdFromPath, resolveActiveProjectId } from "../active-project";

describe("resolveActiveProjectId", () => {
  it("prefers the URL param when on /projects/:id", () => {
    expect(
      resolveActiveProjectId({
        routeProjectId: "proj-from-url",
        activeTaskProjectId: "proj-from-task",
      }),
    ).toBe("proj-from-url");
  });

  it("falls back to the active task's projectId on task routes", () => {
    expect(
      resolveActiveProjectId({
        routeProjectId: undefined,
        activeTaskProjectId: "proj-from-task",
      }),
    ).toBe("proj-from-task");
  });

  it("returns null when there's no URL param and the task is orphan (pre-052 / projectId null)", () => {
    // Orphan legacy tasks must NOT falsely highlight the first project in
    // the rail — breadcrumb resolution to Inbox is a separate concern.
    expect(
      resolveActiveProjectId({
        routeProjectId: undefined,
        activeTaskProjectId: null,
      }),
    ).toBeNull();
  });

  it("returns null when nothing is active (e.g. /login accidentally wrapped)", () => {
    expect(
      resolveActiveProjectId({
        routeProjectId: undefined,
        activeTaskProjectId: null,
      }),
    ).toBeNull();
  });
});

describe("projectIdFromPath", () => {
  const uuid = "00000000-0000-0000-0000-000000000001";

  it("extracts the id from /projects/:id", () => {
    expect(projectIdFromPath(`/projects/${uuid}`)).toBe(uuid);
  });

  it("extracts the id from /projects/:id/... (trailing segment)", () => {
    expect(projectIdFromPath(`/projects/${uuid}/files`)).toBe(uuid);
  });

  it("returns null for non-project paths", () => {
    expect(projectIdFromPath("/")).toBeNull();
    expect(projectIdFromPath("/projects")).toBeNull();
    expect(projectIdFromPath("/tasks/abc")).toBeNull();
    expect(projectIdFromPath(`/t/${uuid}`)).toBeNull();
  });

  it("rejects non-UUID project slugs", () => {
    expect(projectIdFromPath("/projects/not-a-uuid")).toBeNull();
    expect(projectIdFromPath("/projects/abc")).toBeNull();
  });
});
