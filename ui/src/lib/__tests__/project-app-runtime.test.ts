import { describe, expect, test } from "bun:test";
import { hasActiveProjectRuntimeServer } from "../project-app-runtime";

describe("hasActiveProjectRuntimeServer", () => {
  test("returns false when the project has no runtime server rows", () => {
    expect(hasActiveProjectRuntimeServer([])).toBe(false);
  });

  test("returns false when the server is not app-capable yet", () => {
    expect(hasActiveProjectRuntimeServer([{ status: "provisioning" }, { status: "bootstrapping" }])).toBe(false);
  });

  test("returns true once the project has an active runtime server", () => {
    expect(hasActiveProjectRuntimeServer([{ status: "active" }])).toBe(true);
  });
});
