import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  materializeAvailableRuntimeManualSkills,
  STUDIO_SAVED_SKILL_CATALOG_SLUG,
} from "../runtime-manual-skill-materialization.ts";

const TASK_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TEAM_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SESSION_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const USER_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const MESSAGE_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const PROVIDER_DIRS = [".claude", ".codex", ".opencode"] as const;
const workerCodexBin = join(import.meta.dir, "../../../node_modules/.bin/codex");

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function savedSkill(slug: string, handbook: string, extraFiles: { path: string; content: string }[] = []) {
  return {
    id: crypto.randomUUID(),
    slug,
    name: slug,
    visibility: "team",
    status: "active",
    owner_team_id: TEAM_ID,
    created_by: USER_ID,
    version_id: crypto.randomUUID(),
    version_label: "v1",
    manifest: { entrypoint: "SKILL.md", files: [{ path: "SKILL.md", content: handbook }, ...extraFiles] },
  };
}

/** One saved skill without frontmatter (the production ERROR) and one with (natively advertised). */
async function materializeCatalog(): Promise<string> {
  const cwdPath = await mkdtemp(join(tmpdir(), "saved-skill-catalog-native-"));
  roots.push(cwdPath);
  const results = [
    [{ team_id: TEAM_ID, project_id: null, actor_user_id: USER_ID }],
    [
      savedSkill("plain-notes", "# Plain notes\nNo frontmatter here."),
      savedSkill(
        "launch-qa",
        "---\nname: launch-qa\ndescription: Run launch QA whenever a page ships\n---\n# Launch QA\nREQUIRED_MARKER",
        [{ path: "nested/SKILL.md", content: "# nested handbook without frontmatter" }],
      ),
    ],
  ];
  const pool = { query: async () => ({ rows: results.shift() ?? [] }) };
  const result = await materializeAvailableRuntimeManualSkills({
    pool: pool as never,
    cwdPath,
    taskId: TASK_ID,
    sessionId: SESSION_ID,
    messageId: MESSAGE_ID,
    chatContextRoot: null,
  });
  expect(result).toEqual({ status: "ready", entryCount: 2, truncated: false });
  return cwdPath;
}

/** Every SKILL.md a native scanner that skips dot-directories would reach. */
async function nativelyVisibleSkillFiles(root: string, rel = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(join(root, rel), { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...(await nativelyVisibleSkillFiles(root, child)));
    else if (entry.name === "SKILL.md") found.push(child);
  }
  return found;
}

describe("saved-skill catalog stays out of native provider skill discovery", () => {
  test("no provider copy exposes a catalog SKILL.md outside a dot-directory, and every handbook_path resolves", async () => {
    const cwdPath = await materializeCatalog();
    for (const providerDir of PROVIDER_DIRS) {
      const catalogRoot = join(cwdPath, providerDir, "skills", STUDIO_SAVED_SKILL_CATALOG_SLUG);
      expect({ providerDir, visible: await nativelyVisibleSkillFiles(catalogRoot) }).toEqual({
        providerDir,
        visible: [],
      });
      const catalog = JSON.parse(await readFile(join(catalogRoot, "catalog.json"), "utf8")) as {
        skills: { slug: string; handbook_path?: string }[];
      };
      const launch = catalog.skills.find((skill) => skill.slug === "launch-qa");
      expect(launch?.handbook_path).toBeDefined();
      expect(await readFile(join(catalogRoot, launch?.handbook_path ?? ""), "utf8")).toContain("REQUIRED_MARKER");
    }
    // Byte parity across the three provider copies.
    const copies = await Promise.all(
      PROVIDER_DIRS.map((dir) =>
        readFile(join(cwdPath, dir, "skills", STUDIO_SAVED_SKILL_CATALOG_SLUG, "catalog.json"), "utf8"),
      ),
    );
    expect(new Set(copies).size).toBe(1);
  });

  test("the pinned Codex CLI does not advertise a catalog entry as a native skill", async () => {
    const cwdPath = await materializeCatalog();
    // Thin and classic Codex run with CODEX_HOME at the capability root's .codex,
    // so `$CODEX_HOME/skills` is exactly the tree the catalog is written into.
    const result = Bun.spawnSync([process.execPath, workerCodexBin, "debug", "prompt-input", "hi"], {
      cwd: cwdPath,
      env: {
        HOME: cwdPath,
        PATH: "/usr/bin:/bin",
        CODEX_HOME: join(cwdPath, ".codex"),
        RUST_LOG: "error",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    const skillsSection = result.stdout.toString().match(/<skills_instructions>[\s\S]*?<\/skills_instructions>/)?.[0];
    expect(skillsSection).toBeDefined();
    expect(skillsSection).not.toContain(STUDIO_SAVED_SKILL_CATALOG_SLUG);
  }, 30_000);
});
