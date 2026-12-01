import { describe, expect, test } from "bun:test";
import { projectsSummary } from "../projects-toolbar";

describe("projectsSummary", () => {
  test("counts projects with the right plural", () => {
    expect(projectsSummary(0, 0)).toBe("0 projects");
    expect(projectsSummary(1, 0)).toBe("1 project");
    expect(projectsSummary(7, 0)).toBe("7 projects");
  });

  test("adds the pinned count only when something is pinned", () => {
    expect(projectsSummary(1, 1)).toBe("1 project · 1 pinned");
    expect(projectsSummary(7, 2)).toBe("7 projects · 2 pinned");
  });
});
