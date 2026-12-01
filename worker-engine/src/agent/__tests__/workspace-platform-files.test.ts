import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveChatContextRoot } from "../chat-context.ts";
import {
  ARTIFACT_MANIFEST_FILE,
  isWorkspacePlatformPath,
  resolveWorkspacePlatformFilePath,
  WORKSPACE_PLATFORM_MANIFEST_MAX_BYTES,
  WORKSPACE_PUSH_PROVENANCE_FILE,
  WORKSPACE_SEED_MANIFEST_FILE,
  WORKSPACE_SYNC_REPORT_FILE,
} from "../workspace-platform-files.ts";

describe("workspace platform-file contracts", () => {
  test("pins every chat-scoped manifest path to the supplied chat context", () => {
    const cwd = "/work/projects/10000000-0000-4000-8000-000000000001";
    const chatContextRoot = resolveChatContextRoot(cwd, "launch");

    expect(ARTIFACT_MANIFEST_FILE).toBe("somic-artifacts.json");
    expect(WORKSPACE_SEED_MANIFEST_FILE).toBe("workspace-seed.json");
    expect(WORKSPACE_SYNC_REPORT_FILE).toBe("somic-workspace-sync-report.json");
    expect(WORKSPACE_PUSH_PROVENANCE_FILE).toBe(".somic/workspace-push-provenance.json");
    expect(WORKSPACE_PLATFORM_MANIFEST_MAX_BYTES).toBe(16 * 1024 * 1024);
    expect(resolveWorkspacePlatformFilePath(cwd, ARTIFACT_MANIFEST_FILE, chatContextRoot)).toBe(
      join(chatContextRoot, ARTIFACT_MANIFEST_FILE),
    );
    expect(resolveWorkspacePlatformFilePath(cwd, WORKSPACE_SEED_MANIFEST_FILE, null)).toBe(
      join(cwd, WORKSPACE_SEED_MANIFEST_FILE),
    );
  });

  test("rejects legacy, sibling-project, and arbitrary platform roots", () => {
    const cwd = "/work/projects/10000000-0000-4000-8000-000000000001";

    for (const untrustedRoot of [
      join(cwd, ".context", "launch"),
      "/work/.somic-chat-contexts/20000000-0000-4000-8000-000000000002/launch",
      "/tmp/launch",
    ]) {
      expect(() => resolveWorkspacePlatformFilePath(cwd, ARTIFACT_MANIFEST_FILE, untrustedRoot)).toThrow(
        "chat context root",
      );
    }
  });

  test("recognizes provider and workspace bootstrap paths without hiding product files", () => {
    for (const path of [
      ".studio/refs/brief.md",
      "workspace-seed.json",
      ".claude/skills/design/SKILL.md",
      ".codex/skills/design/SKILL.md",
      ".opencode/skills/design/SKILL.md",
    ]) {
      expect(isWorkspacePlatformPath(path)).toBe(true);
    }
    expect(isWorkspacePlatformPath("README.md")).toBe(false);
  });

  test("keeps chat-scoped artifact guidance identical across every provider skill tree", () => {
    const workerRoot = join(import.meta.dir, "..", "..", "..");
    const skillPaths = [
      "src/agent/capabilities/skills/artifact-planning/SKILL.md",
      ".claude/skills/artifact-planning/SKILL.md",
      ".codex/skills/artifact-planning/SKILL.md",
      ".opencode/skills/artifact-planning/SKILL.md",
    ];
    const skills = skillPaths.map((path) => readFileSync(join(workerRoot, path), "utf-8"));

    expect(new Set(skills).size).toBe(1);
    expect(skills[0]).toContain("make every path relative to WORKSPACE ROOT");
  });
});
