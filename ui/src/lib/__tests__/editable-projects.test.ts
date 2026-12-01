import { describe, expect, test } from "bun:test";
import type { Project } from "../../api/projects";
import { editableProjects } from "../editable-projects";

function project(id: string, overrides: Partial<Project> = {}): Project {
  return { id, status: "active", currentUserCanEdit: true, ...overrides } as Project;
}

describe("editableProjects", () => {
  const team = [
    project("mine"),
    project("read-only", { currentUserCanEdit: false }),
    project("old", { status: "archived" }),
  ];

  test("keeps the team's active projects the viewer can edit", () => {
    expect(editableProjects(team, null).map((p) => p.id)).toEqual(["mine"]);
  });

  test("adds a project shared from another team that the viewer can edit", () => {
    expect(editableProjects(team, project("shared")).map((p) => p.id)).toEqual(["mine", "shared"]);
  });

  test("leaves out a shared project the viewer can only view, or one that is archived", () => {
    expect(editableProjects(team, project("shared", { currentUserCanEdit: false })).map((p) => p.id)).toEqual(["mine"]);
    expect(editableProjects(team, project("shared", { status: "archived" })).map((p) => p.id)).toEqual(["mine"]);
  });

  test("does not list a team project twice", () => {
    expect(editableProjects(team, team[0] ?? null).map((p) => p.id)).toEqual(["mine"]);
  });
});
