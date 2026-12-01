import { describe, expect, test } from "bun:test";
import { DEFAULT_PROJECT_IGNORE } from "../project-ignore-default.ts";
import { compileWorkspaceIgnoreEntries, matchesWorkspaceIgnoreRules } from "../workspace-ignore-rules.ts";

describe("DEFAULT_PROJECT_IGNORE", () => {
  test("is the owner-approved list, in order", () => {
    expect([...DEFAULT_PROJECT_IGNORE]).toEqual([
      "node_modules/",
      ".next/",
      ".nuxt/",
      ".svelte-kit/",
      ".turbo/",
      ".parcel-cache/",
      ".cache/",
      ".venv/",
      "venv/",
      "__pycache__/",
      ".pytest_cache/",
      ".mypy_cache/",
      ".ruff_cache/",
      "/vendor/",
      ".worktrees/",
    ]);
  });

  test("every entry compiles as a folder rule and publish output, env and source stay copied", () => {
    const { rules, warnings } = compileWorkspaceIgnoreEntries([...DEFAULT_PROJECT_IGNORE], []);
    expect(warnings).toEqual([]);
    expect(rules).toHaveLength(DEFAULT_PROJECT_IGNORE.length);
    expect(rules.every((rule) => rule.directoryOnly)).toBe(true);
    expect(matchesWorkspaceIgnoreRules("app/node_modules", rules, true)).toBe(true);
    for (const kept of ["dist", "build", "out", ".git", "src"]) {
      expect(matchesWorkspaceIgnoreRules(kept, rules, true)).toBe(false);
    }
    expect(matchesWorkspaceIgnoreRules(".env", rules, false)).toBe(false);
    expect(matchesWorkspaceIgnoreRules("vendor", rules, true)).toBe(true);
    expect(matchesWorkspaceIgnoreRules("assets/vendor", rules, true)).toBe(false);
  });
});
