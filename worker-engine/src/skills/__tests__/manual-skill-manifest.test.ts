import { describe, expect, test } from "bun:test";
import { parseManualSkillManifestFiles } from "../manual-skill-manifest.ts";

describe("parseManualSkillManifestFiles", () => {
  test("returns the exact non-empty canonical handbook and supplementary files", () => {
    const result = parseManualSkillManifestFiles({
      entrypoint: "SKILL.md",
      files: [
        { path: "SKILL.md", content: "# Exact\n" },
        { path: "references/checklist.md", content: "- verify" },
      ],
    });

    expect(result).toMatchObject({
      valid: true,
      handbook: { path: "SKILL.md", content: "# Exact\n" },
    });
    expect(result.files).toHaveLength(2);
  });

  test.each([
    ["a mismatched entrypoint", { entrypoint: "skill.md", files: [{ path: "SKILL.md", content: "# Skill" }] }],
    ["a missing entrypoint", { files: [{ path: "SKILL.md", content: "# Skill" }] }],
    [
      "a case-folded collision",
      {
        entrypoint: "SKILL.md",
        files: [
          { path: "SKILL.md", content: "# Skill" },
          { path: "skill.md", content: "alias" },
        ],
      },
    ],
  ])("rejects %s", (_label, manifest) => {
    expect(parseManualSkillManifestFiles(manifest)).toMatchObject({ valid: false, handbook: null });
  });

  test.each([
    ["a lowercase alias", [{ path: "skill.md", content: "# Skill" }]],
    ["a blank handbook", [{ path: "SKILL.md", content: "  \n" }]],
    ["no handbook", [{ path: "reference.md", content: "notes" }]],
  ])("reports %s as having no executable handbook", (_label, files) => {
    expect(parseManualSkillManifestFiles({ entrypoint: "SKILL.md", files })).toMatchObject({
      valid: true,
      handbook: null,
    });
  });
});
