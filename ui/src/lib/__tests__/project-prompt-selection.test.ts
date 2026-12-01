import { describe, expect, it } from "bun:test";
import { type ProjectPromptOption, resolveProjectPromptDefaultId } from "../project-prompt-selection";

function project(input: Partial<ProjectPromptOption> & { id: string }): ProjectPromptOption {
  return {
    id: input.id,
    name: input.name ?? input.id,
    kind: input.kind ?? "standard",
    status: input.status ?? "active",
    currentUserCanEdit: input.currentUserCanEdit ?? true,
    isFavorite: input.isFavorite ?? false,
  };
}

describe("resolveProjectPromptDefaultId", () => {
  it("keeps the current editable selection when still available", () => {
    expect(
      resolveProjectPromptDefaultId({
        projects: [project({ id: "default", kind: "inbox" }), project({ id: "current" })],
        lastProjectId: "default",
        currentProjectId: "current",
      }),
    ).toBe("current");
  });

  it("prefers the last visited editable project", () => {
    expect(
      resolveProjectPromptDefaultId({
        projects: [project({ id: "default", kind: "inbox" }), project({ id: "recent" })],
        lastProjectId: "recent",
        currentProjectId: null,
      }),
    ).toBe("recent");
  });

  it("prefers the first editable favorite before the last visited project", () => {
    expect(
      resolveProjectPromptDefaultId({
        projects: [project({ id: "default", kind: "inbox" }), project({ id: "recent" }), project({ id: "favorite" })],
        favoriteProjectIds: ["favorite"],
        lastProjectId: "recent",
        currentProjectId: null,
      }),
    ).toBe("favorite");
  });

  it("keeps the current editable project ahead of favorites", () => {
    expect(
      resolveProjectPromptDefaultId({
        projects: [project({ id: "current" }), project({ id: "favorite" })],
        favoriteProjectIds: ["favorite"],
        lastProjectId: null,
        currentProjectId: "current",
      }),
    ).toBe("current");
  });

  it("skips missing, archived, and view-only favorites", () => {
    expect(
      resolveProjectPromptDefaultId({
        projects: [
          project({ id: "archived", status: "archived" }),
          project({ id: "view-only", currentUserCanEdit: false }),
          project({ id: "fallback" }),
        ],
        favoriteProjectIds: ["missing", "archived", "view-only"],
        lastProjectId: null,
        currentProjectId: null,
      }),
    ).toBe("fallback");
  });

  it("falls back to the editable Default Project inbox", () => {
    expect(
      resolveProjectPromptDefaultId({
        projects: [project({ id: "client", currentUserCanEdit: true }), project({ id: "default", kind: "inbox" })],
        lastProjectId: "missing",
        currentProjectId: null,
      }),
    ).toBe("default");
  });

  it("skips archived and view-only projects", () => {
    expect(
      resolveProjectPromptDefaultId({
        projects: [
          project({ id: "archived", status: "archived", kind: "inbox" }),
          project({ id: "view-only", currentUserCanEdit: false }),
          project({ id: "editable" }),
        ],
        lastProjectId: "view-only",
        currentProjectId: "archived",
      }),
    ).toBe("editable");
  });

  it("returns null when no project can accept a prompt", () => {
    expect(
      resolveProjectPromptDefaultId({
        projects: [project({ id: "view-only", currentUserCanEdit: false })],
        lastProjectId: null,
        currentProjectId: null,
      }),
    ).toBeNull();
  });
});
