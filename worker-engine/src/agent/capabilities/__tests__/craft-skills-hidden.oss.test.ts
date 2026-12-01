import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SKILL_HANDBOOKS } from "@/agent/capabilities/metadata.ts";
import { installWorkspaceCapabilities } from "@/agent/subagents/bootstrap.ts";

// Open-source edition: the Awesomic craft handbooks are served by Production to connected
// instances, so the bundled tree holds only the operational skills that document core tools.
const WORKER_ROOT = join(import.meta.dir, "../../../..");
const SKILLS_ROOT = join(WORKER_ROOT, "src/agent/capabilities/skills");
const OPERATIONAL = [
  "agent-fusion",
  "artifact-planning",
  "memory-transfer",
  "remotion-video",
  "schedule-management",
  "site-management",
  "skill-creation",
  "workspace-safety",
];

const workspaces: string[] = [];
afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("bundled skills without the Awesomic craft handbooks", () => {
  test("the closed handbook list, filtered by present files, is the operational set", () => {
    const present = SKILL_HANDBOOKS.filter((slug) => existsSync(join(SKILLS_ROOT, slug, "SKILL.md")));
    expect([...present].sort()).toEqual([
      "agent-fusion",
      "artifact-planning",
      "remotion-video",
      "schedule-management",
      "skill-creation",
      "workspace-safety",
    ]);
    expect(present.length).toBeLessThan(SKILL_HANDBOOKS.length);
  });

  test("the agent bootstrap installs exactly the operational skills for every provider", async () => {
    expect((await readdir(SKILLS_ROOT)).sort()).toEqual(OPERATIONAL);
    const workspace = await mkdtemp(join(tmpdir(), "oss-craft-skills-"));
    workspaces.push(workspace);
    await installWorkspaceCapabilities(workspace, WORKER_ROOT);
    for (const provider of ["claude", "codex", "opencode"]) {
      expect((await readdir(join(workspace, `.${provider}/skills`))).sort()).toEqual(OPERATIONAL);
    }
    expect((await readdir(join(workspace, ".codex/agents"))).length).toBeGreaterThan(0);
  });
});
