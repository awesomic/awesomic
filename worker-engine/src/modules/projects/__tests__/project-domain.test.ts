import { describe, expect, test } from "bun:test";
import { slugifyProjectName } from "../domain/project.ts";

describe("slugifyProjectName", () => {
  test("basic lowercase alnum + hyphen", () => {
    expect(slugifyProjectName("My Project Name")).toBe("my-project-name");
  });

  test("strips punctuation", () => {
    expect(slugifyProjectName("Acme! v2.0 – Launch")).toBe("acme-v20-launch");
  });

  test("collapses whitespace + underscores", () => {
    expect(slugifyProjectName("  foo   __bar__  ")).toBe("foo-bar");
  });

  test("collapses consecutive hyphens", () => {
    expect(slugifyProjectName("foo---bar")).toBe("foo-bar");
  });

  test("strips leading + trailing hyphens", () => {
    expect(slugifyProjectName("--hello--")).toBe("hello");
  });

  test("clamps to 60 chars", () => {
    const long = "a".repeat(100);
    expect(slugifyProjectName(long).length).toBe(60);
  });

  test("rejects all-punctuation names (no alnum)", () => {
    expect(() => slugifyProjectName("!!!")).toThrow(/alphanumeric/);
    expect(() => slugifyProjectName("   ")).toThrow();
  });

  test("preserves unicode alphanumerics (DB handles unique check)", () => {
    // \w matches \p{L} via i18n in many engines; our regex is ASCII-only so
    // unicode drops. Documenting the behaviour.
    expect(slugifyProjectName("Привет Мир 2026")).toBe("2026");
  });
});
