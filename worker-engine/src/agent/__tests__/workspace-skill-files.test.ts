import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeSkillFilePath, safeSkillSlug, writeWorkspaceSkillFiles } from "../workspace.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-workspace-skill-files-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("writeWorkspaceSkillFiles", () => {
  test("writes confined skill files into the existing provider trees and skips traversal paths", async () => {
    const result = await writeWorkspaceSkillFiles({
      cwdPath: root,
      slug: "launch-qa",
      files: [
        { path: "SKILL.md", content: "# Launch QA" },
        { path: "../escape.md", content: "pwned" },
      ],
    });

    expect(result.confinedSlug).toBe("launch-qa");
    expect(result.skippedFilePaths).toEqual(["../escape.md"]);
    expect(await Bun.file(join(root, ".codex", "skills", "launch-qa", "SKILL.md")).text()).toBe("# Launch QA");
    expect(await Bun.file(join(root, ".claude", "skills", "launch-qa", "SKILL.md")).text()).toBe("# Launch QA");
    expect(await Bun.file(join(root, ".opencode", "skills", "launch-qa", "SKILL.md")).text()).toBe("# Launch QA");
    expect(await Bun.file(join(root, "escape.md")).exists()).toBe(false);
    expect(safeSkillSlug("launch-qa")).toBe("launch-qa");
    expect(safeSkillFilePath("../escape.md")).toBeNull();
  });

  test("accepts only canonical skill file paths", () => {
    expect(safeSkillFilePath("references/guide.md")).toBe("references/guide.md");
    for (const path of [
      " SKILL.md",
      "SKILL.md ",
      "refs//guide.md",
      "refs/./guide.md",
      "refs/../guide.md",
      "refs\\guide.md",
      "refs/guide.md\n",
      "refs/guide.md\0",
      "re\u0301fs/guide.md",
    ]) {
      expect(safeSkillFilePath(path)).toBeNull();
    }
  });

  test("replaces the exact provider skill trees so files removed from a newer version do not survive", async () => {
    await writeWorkspaceSkillFiles({
      cwdPath: root,
      slug: "launch-qa",
      files: [
        { path: "SKILL.md", content: "# Launch QA v1" },
        { path: "references/legacy.md", content: "legacy instructions" },
      ],
    });

    await writeWorkspaceSkillFiles({
      cwdPath: root,
      slug: "launch-qa",
      files: [{ path: "SKILL.md", content: "# Launch QA v2" }],
    });

    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      expect(await Bun.file(join(root, providerDir, "skills", "launch-qa", "SKILL.md")).text()).toBe("# Launch QA v2");
      expect(await Bun.file(join(root, providerDir, "skills", "launch-qa", "references", "legacy.md")).exists()).toBe(
        false,
      );
    }
  });

  test("does not follow a planted provider-directory symlink", async () => {
    const outside = await mkdtemp(join(tmpdir(), "agent-workspace-skill-outside-"));
    try {
      await symlink(outside, join(root, ".claude"), "dir");

      await expect(
        writeWorkspaceSkillFiles({
          cwdPath: root,
          slug: "launch-qa",
          files: [{ path: "SKILL.md", content: "# Launch QA" }],
        }),
      ).rejects.toThrow();

      expect(await Bun.file(join(outside, "skills", "launch-qa", "SKILL.md")).exists()).toBe(false);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});
