import { describe, expect, test } from "bun:test";
import { resolveExternalChatContextRoot } from "@/agent/chat-context-paths.ts";
import { resolveProviderStatePaths } from "@/agent/providers/provider-state-paths.ts";
import { matchesWorkspaceIgnoreRules } from "@/agent/workspace-ignore-rules.ts";
import { loadDriveIgnoreRules } from "../drive-runtime-config.ts";
import { PROJECT_DRIVE_LEASE_REASONS } from "../project-drive-access.ts";
import { createFakeProjectDriveAccess } from "./fake-project-drive-access.ts";

const PROJECT = "22222222-2222-4222-8222-222222222222";
const CONFIG = "somic.runtime.json";
const text = (value: unknown) => JSON.stringify(value);
const decode = (bytes: Uint8Array | null) => new TextDecoder().decode(bytes ?? new Uint8Array());

async function openLease(config?: string) {
  const fake = createFakeProjectDriveAccess();
  const lease = await fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
  if (config !== undefined) await lease.writeFile(CONFIG, new TextEncoder().encode(config));
  return { fake, lease };
}

/** User data that only the project's own config may ignore. */
const USER_DATA = [
  "node_modules/react/index.js",
  ".next/server/app.js",
  ".venv/lib/x.py",
  "src/__pycache__/a.pyc",
  ".cache/x",
  ".git/HEAD",
  "app.db-wal",
  "app.db-shm",
];

describe("Drive runtime config: the project's own ignore list only", () => {
  test("no config, or a config with no ignore, ignores nothing the user owns and writes nothing", async () => {
    for (const config of [undefined, text({ dev_command: "bun run dev" })]) {
      const { fake, lease } = await openLease(config);
      const loaded = await loadDriveIgnoreRules(lease);
      expect(loaded).toMatchObject({ usable: true, warnings: [] });
      for (const path of USER_DATA) expect(matchesWorkspaceIgnoreRules(path, loaded.rules)).toBe(false);
      // Loading the rules never writes the user's file.
      expect(fake.paths(PROJECT)).toEqual(config === undefined ? [] : [CONFIG]);
      if (config !== undefined) expect(decode(fake.fileBytes(PROJECT, CONFIG))).toBe(config);
    }
  });

  test("an explicit list applies exactly as written, .git and the WAL pair included", async () => {
    const own = await loadDriveIgnoreRules((await openLease(text({ ignore: ["tmp/", ".git/", "*-wal"] }))).lease);
    expect(own.usable).toBe(true);
    expect(matchesWorkspaceIgnoreRules("tmp/x.log", own.rules)).toBe(true);
    expect(matchesWorkspaceIgnoreRules(".git/HEAD", own.rules)).toBe(true);
    expect(matchesWorkspaceIgnoreRules("app.db-wal", own.rules)).toBe(true);
    expect(matchesWorkspaceIgnoreRules("app.db-shm", own.rules)).toBe(false);
    expect(matchesWorkspaceIgnoreRules("node_modules/react/index.js", own.rules)).toBe(false);
    const empty = await loadDriveIgnoreRules((await openLease(text({ ignore: [] }))).lease);
    for (const path of USER_DATA) expect(matchesWorkspaceIgnoreRules(path, empty.rules)).toBe(false);
  });

  test("only Studio's temp names and lost+found are structural, whatever the config says", async () => {
    for (const config of [undefined, "{broken", text({ ignore: [] })]) {
      const { rules } = await loadDriveIgnoreRules((await openLease(config)).lease);
      expect(matchesWorkspaceIgnoreRules("lost+found/#12", rules)).toBe(true);
      expect(matchesWorkspaceIgnoreRules("src/.somic-write-abc", rules)).toBe(true);
      expect(matchesWorkspaceIgnoreRules("videos/.somic-stream-11111111-1111-4111-8111-111111111111.part", rules)).toBe(
        true,
      );
      expect(matchesWorkspaceIgnoreRules("videos/cut.part", rules)).toBe(false);
    }
  });

  test("a broken config ignores nothing, says why, and is left as written", async () => {
    const { fake, lease } = await openLease("{broken");
    const broken = await loadDriveIgnoreRules(lease);
    expect(broken.usable).toBe(false);
    expect(broken.warnings.join(" ")).toContain("not valid JSON");
    for (const path of USER_DATA) expect(matchesWorkspaceIgnoreRules(path, broken.rules)).toBe(false);
    expect(decode(fake.fileBytes(PROJECT, CONFIG))).toBe("{broken");
  });

  test("a project's own Claude files are project files the mirror shows, whatever the config says", async () => {
    for (const config of [undefined, "{broken", text({ ignore: ["tmp/"] })]) {
      const { rules } = await loadDriveIgnoreRules((await openLease(config)).lease);
      expect(matchesWorkspaceIgnoreRules(".claude/skills/my-skill/SKILL.md", rules)).toBe(false);
      expect(matchesWorkspaceIgnoreRules(".claude/settings.json", rules)).toBe(false);
    }
  });

  test("every provider keeps its seed and state in the chat's private folder, never the project root", () => {
    const project = `/vercel/sandbox/artifacts/projects/${PROJECT}`;
    const context = resolveExternalChatContextRoot(project, PROJECT, "chat-a");
    const paths = resolveProviderStatePaths(project, context);
    for (const dir of [
      paths.claudeConfigDir,
      paths.codexHome,
      paths.openCodeConfigDir,
      paths.openCodeXdgConfigHome,
      paths.cursorConfigDir,
    ]) {
      expect(dir?.startsWith(`${context}/`)).toBe(true);
    }
  });
});
