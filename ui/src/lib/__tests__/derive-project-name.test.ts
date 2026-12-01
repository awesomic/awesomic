import { describe, expect, it } from "bun:test";
import { deriveProjectName } from "../derive-project-name";

describe("deriveProjectName", () => {
  it("returns 'Untitled project' on empty list", () => {
    expect(deriveProjectName([])).toBe("Untitled project");
  });

  it("strips the extension and capitalises", () => {
    expect(deriveProjectName([{ name: "brand-guide.pdf" }])).toBe("Brand guide");
  });

  it("collapses underscores and dashes to spaces", () => {
    expect(deriveProjectName([{ name: "my_brand-kit_final.zip" }])).toBe("My brand kit final");
  });

  it("uses only the first file when multiple are dropped", () => {
    expect(deriveProjectName([{ name: "first.png" }, { name: "second.jpg" }])).toBe("First");
  });

  it("falls back when the stem is whitespace-only", () => {
    expect(deriveProjectName([{ name: ".env" }])).toBe("Untitled project");
    expect(deriveProjectName([{ name: "   .png" }])).toBe("Untitled project");
  });

  it("preserves already-capitalised names", () => {
    expect(deriveProjectName([{ name: "Onboarding.fig" }])).toBe("Onboarding");
  });

  it("handles files with no extension", () => {
    expect(deriveProjectName([{ name: "readme" }])).toBe("Readme");
  });

  it("handles files with multiple dots (keeps everything before the LAST dot)", () => {
    expect(deriveProjectName([{ name: "my.project.notes.md" }])).toBe("My.project.notes");
  });
});
