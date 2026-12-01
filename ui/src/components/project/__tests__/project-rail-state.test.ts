import { describe, expect, test } from "bun:test";
import {
  expandRailProject,
  isRailProjectExpanded,
  type RailProjectExpansionState,
  toggleRailProjectExpansion,
} from "../project-rail-state";

function state(expanded: readonly string[] = [], collapsed: readonly string[] = []): RailProjectExpansionState {
  return {
    expandedProjectIds: new Set(expanded),
    collapsedProjectIds: new Set(collapsed),
  };
}

describe("project-rail-state", () => {
  test("active project defaults open but can be explicitly collapsed", () => {
    const initial = state();
    expect(
      isRailProjectExpanded({
        projectId: "default-project",
        active: true,
        hasQuery: false,
        expansion: initial,
      }),
    ).toBe(true);

    const collapsed = toggleRailProjectExpansion(initial, "default-project", true);

    expect(
      isRailProjectExpanded({
        projectId: "default-project",
        active: true,
        hasQuery: false,
        expansion: collapsed,
      }),
    ).toBe(false);
  });

  test("collapsed active project can be reopened", () => {
    const reopened = toggleRailProjectExpansion(state([], ["default-project"]), "default-project", false);

    expect(
      isRailProjectExpanded({
        projectId: "default-project",
        active: true,
        hasQuery: false,
        expansion: reopened,
      }),
    ).toBe(true);
  });

  test("search expands matching projects without clearing explicit collapse state", () => {
    const expansion = state([], ["default-project"]);

    expect(
      isRailProjectExpanded({
        projectId: "default-project",
        active: true,
        hasQuery: true,
        expansion,
      }),
    ).toBe(true);
    expect(expansion.collapsedProjectIds.has("default-project")).toBe(true);
  });

  test("inactive project expansion follows explicit state", () => {
    const expanded = toggleRailProjectExpansion(state(), "side-project", false);

    expect(
      isRailProjectExpanded({
        projectId: "side-project",
        active: false,
        hasQuery: false,
        expansion: expanded,
      }),
    ).toBe(true);
  });

  test("project-name navigation persists expansion and clears an explicit collapse", () => {
    const expanded = expandRailProject(state(["other"], ["default-project"]), "default-project");

    expect([...expanded.expandedProjectIds]).toEqual(["other", "default-project"]);
    expect(expanded.collapsedProjectIds.has("default-project")).toBe(false);
  });
});
