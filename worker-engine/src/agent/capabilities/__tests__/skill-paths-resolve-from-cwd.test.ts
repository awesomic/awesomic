import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentProviderId } from "@/shared/types/events.ts";
import { STUDIO_SAVED_SKILL_CATALOG_SLUG } from "../../runtime-manual-skill-materialization.ts";
import { installWorkspaceCapabilities } from "../../subagents/bootstrap.ts";
import { buildWorkspacePrompt } from "../../workspace-prompt.ts";
import { PROVIDER_SKILL_DIRECTORY, SOMIC_AGENT_CAPABILITY_ROOT_ENV } from "../provider-skill-paths.ts";

// A project chat's real layout: the agent runs in the project folder, while
// Studio's skill trees live in the chat's private context root beside it.
// Every place that tells an agent where a skill file is must name a path that
// opens from the project folder; a bare `./.codex/skills/...` does not.
const WORKER_ROOT = resolve(import.meta.dir, "../../../..");
const SCOPED_ROOT = `\${${SOMIC_AGENT_CAPABILITY_ROOT_ENV}:-.}`;
const PROVIDERS: readonly AgentProviderId[] = ["codex", "claude", "opencode", "cursor"];

let root: string;
let cwd: string;
let contextRoot: string;

/** Open a path the way the agent's shell does: from cwd, with the capability-root variable set. */
function opensFromCwd(path: string): boolean {
  return existsSync(resolve(cwd, path.replaceAll(SCOPED_ROOT, contextRoot)));
}

async function listSkillMarkdown(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name === "SKILL.md") out.push(join(entry.parentPath, entry.name));
  }
  return out;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "skill-paths-from-cwd-"));
  cwd = join(root, "artifacts/projects/p1");
  contextRoot = join(root, "artifacts/.somic-chat-contexts/p1/chat-a");
  await mkdir(cwd, { recursive: true });
  await mkdir(contextRoot, { recursive: true });
  await installWorkspaceCapabilities(contextRoot, WORKER_ROOT);
  for (const dir of new Set(Object.values(PROVIDER_SKILL_DIRECTORY))) {
    const catalog = join(contextRoot, dir, "skills", STUDIO_SAVED_SKILL_CATALOG_SLUG, "catalog.json");
    await mkdir(join(catalog, ".."), { recursive: true });
    await writeFile(catalog, "{}");
  }
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("skill paths given to an agent open from the project folder", () => {
  test("the fixture reproduces the broken guess: no skill tree inside the project folder", () => {
    expect(existsSync(join(contextRoot, ".codex/skills/remotion-video/SKILL.md"))).toBe(true);
    expect(opensFromCwd(".codex/skills/remotion-video/SKILL.md")).toBe(false);
    expect(opensFromCwd("./.codex/skills/presentation-design/SKILL.md")).toBe(false);
  });

  for (const provider of PROVIDERS) {
    test(`${provider}: every handbook and saved-skill catalog path in the Studio prompt opens`, () => {
      const prompt = buildWorkspacePrompt(provider, cwd, "Make a short product video", undefined, [], {
        chatContextRoot: contextRoot,
        useCliSkillHandbooks: true,
        savedSkillCatalogStatus: "ready",
      });
      const paths = [...prompt.matchAll(/`(\.\/[^`]*?(?:SKILL\.md|catalog\.json))`/g)].map((match) => match[1] ?? "");
      const dir = PROVIDER_SKILL_DIRECTORY[provider];
      expect(paths.some((path) => path.endsWith(`${dir}/skills/remotion-video/SKILL.md`))).toBe(true);
      expect(paths.some((path) => path.endsWith(`${dir}/skills/presentation-design/SKILL.md`))).toBe(true);
      expect(paths.some((path) => path.endsWith(`/${STUDIO_SAVED_SKILL_CATALOG_SLUG}/catalog.json`))).toBe(true);
      expect(paths.filter((path) => !opensFromCwd(path))).toEqual([]);
    });
  }

  test("every skill handbook named by a generated Codex agent file opens", async () => {
    const agentsDir = join(contextRoot, ".codex/agents");
    const paths: string[] = [];
    for (const name of await readdir(agentsDir)) {
      const content = await readFile(join(agentsDir, name), "utf-8");
      for (const match of content.matchAll(/^- (\S+\/SKILL\.md)$/gm)) paths.push(match[1] ?? "");
    }
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((path) => !opensFromCwd(path))).toEqual([]);
  });

  test("every skill-tree path inside an installed provider skill opens", async () => {
    const pathPattern =
      /(?:\$\{SOMIC_AGENT_CAPABILITY_ROOT:-\.\}|\.)\/\.(?:claude|codex|opencode)\/skills\/[A-Za-z0-9._/-]+/g;
    const paths: string[] = [];
    for (const dir of new Set(Object.values(PROVIDER_SKILL_DIRECTORY))) {
      for (const file of await listSkillMarkdown(join(contextRoot, dir, "skills"))) {
        for (const match of (await readFile(file, "utf-8")).matchAll(pathPattern)) paths.push(match[0]);
      }
    }
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((path) => !opensFromCwd(path))).toEqual([]);
  });
});
