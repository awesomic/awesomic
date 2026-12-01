import { describe, expect, it } from "bun:test";
import { selectSavedSkillMarkdown } from "../skill-text-preview";

describe("selectSavedSkillMarkdown", () => {
  it("picks the exact SKILL.md path over other files", () => {
    expect(
      selectSavedSkillMarkdown(
        [
          { path: "NOTES.md", content: "helper notes" },
          { path: "SKILL.md", content: "# Brand consistency" },
        ],
        "NOTES.md",
      ),
    ).toEqual({
      path: "SKILL.md",
      text: "# Brand consistency",
      error: null,
    });
  });

  it("accepts entrypoint SKILL.md when that path is present", () => {
    expect(selectSavedSkillMarkdown([{ path: "SKILL.md", content: "# Exact handbook" }], "SKILL.md")).toEqual({
      path: "SKILL.md",
      text: "# Exact handbook",
      error: null,
    });
  });

  it("fails closed when another entrypoint has content but SKILL.md is missing", () => {
    expect(selectSavedSkillMarkdown([{ path: "README.md", content: "not the handbook" }], "README.md")).toEqual({
      path: null,
      text: null,
      error: "This saved skill has no SKILL.md.",
    });
  });

  it("fails closed when files are empty or SKILL.md has no content", () => {
    expect(selectSavedSkillMarkdown([], "SKILL.md")).toEqual({
      path: null,
      text: null,
      error: "This saved skill has no SKILL.md.",
    });
    expect(selectSavedSkillMarkdown([{ path: "SKILL.md", content: "" }], "SKILL.md")).toEqual({
      path: null,
      text: null,
      error: "This saved skill has no SKILL.md.",
    });
  });

  it("fails closed when SKILL.md is whitespace-only", () => {
    expect(selectSavedSkillMarkdown([{ path: "SKILL.md", content: "  \n\t  " }], "SKILL.md")).toEqual({
      path: null,
      text: null,
      error: "This saved skill has no SKILL.md.",
    });
  });
});
