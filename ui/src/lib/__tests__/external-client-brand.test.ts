import { describe, expect, test } from "bun:test";
import { externalClientBrand, externalClientName } from "../external-client-brand";

describe("externalClientBrand", () => {
  test("reads the agent app from the connect client label", () => {
    expect(externalClientBrand("Claude Code (awesomic)")).toBe("claude");
    expect(externalClientBrand("Codex (awesomic)")).toBe("codex");
    expect(externalClientBrand("Cursor")).toBe("cursor");
    expect(externalClientBrand("OpenCode (team)")).toBe("opencode");
    expect(externalClientBrand("Gemini CLI")).toBe("gemini");
  });

  test("returns null for a client it does not know, so the UI falls back to the name", () => {
    expect(externalClientBrand("Desktop helper")).toBeNull();
    expect(externalClientBrand("Claudette")).toBeNull();
  });

  test("ignores another app's name in the workspace suffix", () => {
    expect(externalClientBrand("Cursor (claude-lab)")).toBe("cursor");
    expect(externalClientBrand("Gemini CLI (codex-team)")).toBe("gemini");
    expect(externalClientBrand("Desktop helper (cursor)")).toBeNull();
  });
});

describe("externalClientName", () => {
  test("drops the workspace suffix", () => {
    expect(externalClientName("Claude Code (awesomic)")).toBe("Claude Code");
    expect(externalClientName("Desktop helper")).toBe("Desktop helper");
  });

  test("keeps a label that is only a parenthetical", () => {
    expect(externalClientName("(awesomic)")).toBe("(awesomic)");
  });
});
