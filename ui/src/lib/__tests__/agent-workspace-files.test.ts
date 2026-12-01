import { describe, expect, it } from "bun:test";
import { isTransientWorkspaceFile } from "../agent-workspace-files";

describe("isTransientWorkspaceFile", () => {
  it("hides deleted temp files emitted by atomic writes", () => {
    expect(isTransientWorkspaceFile("index.html.tmp.40810.abfc08190d45", true)).toBe(true);
    expect(isTransientWorkspaceFile("nested/page.html.tmp.123", true)).toBe(true);
  });

  it("keeps real files and non-deleted temp paths visible", () => {
    expect(isTransientWorkspaceFile("index.html", false)).toBe(false);
    expect(isTransientWorkspaceFile("images/hero.jpg", false)).toBe(false);
    expect(isTransientWorkspaceFile("index.html.tmp.40810.abfc08190d45", false)).toBe(false);
  });
});
