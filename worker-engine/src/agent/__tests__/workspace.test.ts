/**
 * agent/workspace.ts — seed + list.
 *
 * No DB needed — pure FS. We exercise:
 *   * seedWorkspace creates cwd + brief/design + bucket dirs (idempotent).
 *   * detectMime returns the right MIME for HTML / images / videos / etc.
 *   * listWorkspaceFiles honours ignore rules + returns sorted relative paths.
 *
 * `watchWorkspace` lives in `workspace-watch.test.ts`: it needs recursive
 * `fs.watch`, which only darwin and win32 provide.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { constants, renameSync, symlinkSync } from "node:fs";
import { access, chmod, mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConflictError } from "@/shared/errors.ts";
import { resolveChatContextRoot } from "../chat-context.ts";
import { DIRECTORY_OPEN_FLAGS, isDirectoryFdTemporaryName, listDirectoryNamesAt } from "../directory-fd.ts";
import { agentFilesystemEnvironment } from "../providers/filesystem-confinement.ts";
import {
  detectMime,
  listWorkspaceFiles,
  listWorkspaceFilesAt,
  normalizeWorkspaceEventPath,
  resolveClaimedWorkspaceMode,
  resolveExistingChatContextForTaskWorkspace,
  resolveProjectWorkspacePath,
  resolveWorkspacePathForTask,
  seedWorkspace,
  WORKSPACE_PROMISED_DIRECTORIES,
  WorkspaceScanLimitError,
} from "../workspace.ts";
import { publishTestChatContext } from "./chat-context-fixture.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-workspace-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("detectMime", () => {
  test.each([
    ["index.html", "text/html"],
    ["design.md", "text/markdown"],
    ["a/b/c.png", "image/png"],
    ["x.jpg", "image/jpeg"],
    ["v.mp4", "video/mp4"],
    ["deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
    ["raw.bin", "application/octet-stream"],
    ["UPPER.PNG", "image/png"],
  ])("%s → %s", (path, mime) => {
    expect(detectMime(path)).toBe(mime);
  });
});

describe("workspace path resolution", () => {
  test("the claimed cwd remains the workspace-mode snapshot after the project flag changes", () => {
    const taskId = randomUUID();
    const projectId = randomUUID();

    expect(resolveClaimedWorkspaceMode(taskId, projectId, join(root, "projects", projectId))).toBe("project");
    expect(resolveClaimedWorkspaceMode(taskId, projectId, join(root, taskId))).toBe("task");
  });

  test("fails closed when a claimed cwd belongs to neither the task nor its current project", () => {
    expect(() => resolveClaimedWorkspaceMode(randomUUID(), randomUUID(), join(root, "projects", randomUUID()))).toThrow(
      ConflictError,
    );
  });

  test("keeps flag-off and projectless tasks on their legacy task roots", async () => {
    const taskId = randomUUID();
    const projectId = randomUUID();
    const legacy = join(root, taskId);
    expect(await resolveWorkspacePathForTask(fakeWorkspacePool(projectId, false), taskId, root)).toBe(legacy);
    expect(await resolveWorkspacePathForTask(fakeWorkspacePool(null, true), taskId, root)).toBe(legacy);
  });

  test("uses one isolated canonical root for each enabled project", async () => {
    const projectId = randomUUID();
    const otherProjectId = randomUUID();
    const first = await resolveWorkspacePathForTask(fakeWorkspacePool(projectId, true), randomUUID(), root);
    const second = await resolveWorkspacePathForTask(fakeWorkspacePool(projectId, true), randomUUID(), root);
    const other = await resolveWorkspacePathForTask(fakeWorkspacePool(otherProjectId, true), randomUUID(), root);

    expect(first).toBe(resolveProjectWorkspacePath(projectId, root));
    expect(second).toBe(first);
    expect(other).toBe(resolveProjectWorkspacePath(otherProjectId, root));
    expect(other).not.toBe(first);
  });

  test("fails closed when the task row is missing", async () => {
    const taskId = randomUUID();
    await expect(resolveWorkspacePathForTask(fakeWorkspacePool(null, false, false), taskId, root)).rejects.toThrow(
      `Task ${taskId} missing while resolving workspace`,
    );
  });

  test("resolves only initialized chat context metadata for a claimed project workspace", async () => {
    const taskId = randomUUID();
    const projectId = randomUUID();
    const projectRoot = resolveProjectWorkspacePath(projectId, root);

    expect(
      await resolveExistingChatContextForTaskWorkspace(
        fakeExistingChatContextPool(projectId, "chat-a", new Date()),
        taskId,
        projectRoot,
      ),
    ).toBe(resolveChatContextRoot(projectRoot, "chat-a"));
    expect(
      await resolveExistingChatContextForTaskWorkspace(
        fakeExistingChatContextPool(projectId, "chat-a", null),
        taskId,
        projectRoot,
      ),
    ).toBeNull();
    await expect(
      resolveExistingChatContextForTaskWorkspace(
        fakeExistingChatContextPool(projectId, "chat-a", null),
        taskId,
        projectRoot,
        { requireInitializedProjectContext: true },
      ),
    ).rejects.toThrow(`Task ${taskId} project chat context is not initialized`);
  });

  test("keeps artifact reads on the legacy root for a claimed task workspace", async () => {
    const taskId = randomUUID();
    const projectId = randomUUID();

    expect(
      await resolveExistingChatContextForTaskWorkspace(
        fakeExistingChatContextPool(projectId, "chat-a", new Date()),
        taskId,
        join(root, taskId),
      ),
    ).toBeNull();
    expect(
      await resolveExistingChatContextForTaskWorkspace(
        fakeExistingChatContextPool(projectId, null, null),
        taskId,
        join(root, taskId),
        { requireInitializedProjectContext: true },
      ),
    ).toBeNull();
  });
});

function fakeWorkspacePool(projectId: string | null, workspaceModelEnabled: boolean, taskExists = true) {
  return {
    async query() {
      return taskExists
        ? { rows: [{ project_id: projectId, workspace_model_enabled: workspaceModelEnabled }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    },
  } as never;
}

function fakeExistingChatContextPool(projectId: string | null, slug: string | null, initializedAt: Date | null) {
  return {
    async query() {
      return {
        rows: [{ project_id: projectId, slug, initialized_at: initializedAt }],
        rowCount: 1,
      };
    },
  } as never;
}

describe("seedWorkspace", () => {
  test("creates cwd + brief + design + bucket dirs", async () => {
    const taskId = randomUUID();
    const r = await seedWorkspace({
      taskId,
      artifactsRoot: root,
      taskBrief: "Make a landing page",
      designMd: "# Brand\nUse Inter.",
    });
    expect(r.cwdPath).toBe(join(root, taskId));
    expect(r.seededFiles.sort()).toEqual(["brief.md", "design.md", "workspace-seed.json"]);

    const files = await listWorkspaceFiles(r.cwdPath);
    const paths = files.map((f) => f.path);
    expect(paths).toContain("brief.md");
    expect(paths).toContain("design.md");
  });

  test("installs provider capability trees into the task workspace", async () => {
    const taskId = randomUUID();
    const r = await seedWorkspace({
      taskId,
      artifactsRoot: root,
      taskBrief: "Make a landing page",
    });

    // Claude uses programmatic agents via SDK — no .claude/agents/*.md files generated.
    const codexDesigner = await Bun.file(join(r.cwdPath, ".codex", "agents", "designer.toml")).text();
    const planningSkill = await Bun.file(join(r.cwdPath, ".claude", "skills", "artifact-planning", "SKILL.md")).text();
    const openCodePlanningSkill = await Bun.file(
      join(r.cwdPath, ".opencode", "skills", "artifact-planning", "SKILL.md"),
    ).text();
    const claudeVideoSkill = await Bun.file(join(r.cwdPath, ".claude", "skills", "remotion-video", "SKILL.md")).text();
    const codexVideoSkill = await Bun.file(join(r.cwdPath, ".codex", "skills", "remotion-video", "SKILL.md")).text();
    const openCodeVideoSkill = await Bun.file(
      join(r.cwdPath, ".opencode", "skills", "remotion-video", "SKILL.md"),
    ).text();

    expect(codexDesigner).toContain("mcp__imagegen__generate_image");
    expect(planningSkill).toContain("artifact");
    expect(openCodePlanningSkill).toContain("artifact");
    expect(claudeVideoSkill).toContain("/.claude/skills/remotion-video/render-video.ts");
    expect(claudeVideoSkill).not.toContain("./.codex/skills/");
    expect(codexVideoSkill).toContain("/.codex/skills/remotion-video/render-video.ts");
    expect(openCodeVideoSkill).toContain("/.opencode/skills/remotion-video/render-video.ts");
    expect(openCodeVideoSkill).not.toContain("./.codex/skills/");
  });

  test("a re-seed with the same files leaves the chat's seed manifest byte-identical", async () => {
    const cwdPath = join(root, "projects", randomUUID());
    await mkdir(cwdPath, { recursive: true });
    const chatContextRoot = await publishTestChatContext(cwdPath, "steady-chat");
    const manifestPath = join(chatContextRoot, "workspace-seed.json");
    const seed = (projectFilesTruncated: boolean) =>
      seedWorkspace({ taskId: randomUUID(), cwdPath, chatContextRoot, projectFilesTruncated });

    await seed(false);
    const first = await Bun.file(manifestPath).text();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await seed(false);
    // The chat context rides every workspace push; a new timestamp alone would resend it.
    expect(await Bun.file(manifestPath).text()).toBe(first);

    await seed(true);
    const changed = await Bun.file(manifestPath).text();
    expect(changed).not.toBe(first);
    expect(JSON.parse(changed).seededAt).not.toBe(JSON.parse(first).seededAt);
  });

  test("isolates capability and manual-skill trees under each chat context", async () => {
    const cwdPath = join(root, "projects", randomUUID());
    const firstContext = resolveChatContextRoot(cwdPath, "first-chat");
    const secondContext = resolveChatContextRoot(cwdPath, "second-chat");
    await mkdir(cwdPath, { recursive: true });
    await publishTestChatContext(cwdPath, "first-chat");
    await publishTestChatContext(cwdPath, "second-chat");

    await seedWorkspace({
      taskId: randomUUID(),
      cwdPath,
      chatContextRoot: firstContext,
      skills: [{ slug: "private-skill", source: "test", files: [{ path: "SKILL.md", content: "# First" }] }],
    });
    await seedWorkspace({
      taskId: randomUUID(),
      cwdPath,
      chatContextRoot: secondContext,
    });

    expect(await Bun.file(join(firstContext, ".claude", "skills", "private-skill", "SKILL.md")).text()).toBe("# First");
    expect(await Bun.file(join(secondContext, ".claude", "skills", "private-skill", "SKILL.md")).exists()).toBe(false);
    expect(await Bun.file(join(cwdPath, ".claude", "skills", "private-skill", "SKILL.md")).exists()).toBe(false);
  });

  test.each([
    ["claude", ".claude"],
    ["codex", ".codex"],
    ["opencode", ".opencode"],
    ["cursor", ".codex"],
  ] as const)("executes the %s Remotion handbook from project cwd with an external chat context", async (_, providerDir) => {
    const projectId = randomUUID();
    const cwdPath = join(root, "projects", projectId);
    await mkdir(cwdPath, { recursive: true });
    const chatContextRoot = await publishTestChatContext(cwdPath, `chat-${providerDir.slice(1)}`);
    await seedWorkspace({ taskId: randomUUID(), cwdPath, chatContextRoot });
    await mkdir(join(chatContextRoot, ".somic"), { recursive: true });
    await writeFile(
      join(chatContextRoot, ".somic", "workspace-apps.json"),
      JSON.stringify({ generated_at: "test", apps: ["video-studio"] }),
    );

    const skillPath = join(chatContextRoot, providerDir, "skills", "remotion-video", "SKILL.md");
    const skill = await Bun.file(skillPath).text();
    const initCommand = skill.match(/```bash\n(bun [^\n]+ init)\n```/)?.[1];
    expect(initCommand).toBeDefined();
    expect(await Bun.file(join(cwdPath, providerDir, "skills", "remotion-video", "SKILL.md")).exists()).toBe(false);

    const temporaryRoot = join(root, "turn-temp", randomUUID());
    await mkdir(temporaryRoot, { recursive: true });
    const env = agentFilesystemEnvironment({
      version: 1,
      kind: "agent_project_and_context_v1",
      projectRoot: cwdPath,
      contextRoot: chatContextRoot,
      temporaryRoot,
      runtimeReadExecuteRoots: ["/usr"],
      authReadRoots: [],
    });
    const child = Bun.spawn(["sh", "-lc", initCommand as string], {
      cwd: cwdPath,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);

    expect(exitCode, stderr).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ ok: true });
    expect(await Bun.file(join(cwdPath, "remotion", "src", "Root.tsx")).exists()).toBe(true);
  });

  test("keeps brief, design, and seed metadata private to the chat context", async () => {
    const cwdPath = join(root, "projects", randomUUID());
    const firstChatContextRoot = resolveChatContextRoot(cwdPath, "first-chat");
    const secondChatContextRoot = resolveChatContextRoot(cwdPath, "second-chat");
    await mkdir(cwdPath, { recursive: true });
    await publishTestChatContext(cwdPath, "first-chat");
    await publishTestChatContext(cwdPath, "second-chat");

    await seedWorkspace({
      taskId: randomUUID(),
      cwdPath,
      chatContextRoot: firstChatContextRoot,
      taskBrief: "First chat brief",
      designMd: "# First chat design",
    });
    await seedWorkspace({
      taskId: randomUUID(),
      cwdPath,
      chatContextRoot: secondChatContextRoot,
      taskBrief: "Second chat brief",
      designMd: "# Second chat design",
    });

    expect(await Bun.file(join(cwdPath, "brief.md")).exists()).toBe(false);
    expect(await Bun.file(join(cwdPath, "design.md")).exists()).toBe(false);
    expect(await Bun.file(join(cwdPath, "workspace-seed.json")).exists()).toBe(false);
    expect(await Bun.file(join(firstChatContextRoot, "brief.md")).exists()).toBe(false);
    expect(await Bun.file(join(secondChatContextRoot, "design.md")).exists()).toBe(false);
    expect(await Bun.file(join(firstChatContextRoot, "workspace-seed.json")).exists()).toBe(true);
    expect(await Bun.file(join(secondChatContextRoot, "workspace-seed.json")).exists()).toBe(true);
  });

  test("materializes project reference seeds in the external chat context", async () => {
    const cwdPath = join(root, "projects", randomUUID());
    const chatContextRoot = resolveChatContextRoot(cwdPath, "refs-chat");
    await mkdir(cwdPath, { recursive: true });
    await publishTestChatContext(cwdPath, "refs-chat");

    await seedWorkspace({
      taskId: randomUUID(),
      cwdPath,
      chatContextRoot,
      files: [
        {
          path: ".studio/refs/imports/source/design.md",
          source: "imports:test",
          content: "# private reference",
          mimeType: "text/markdown",
        },
      ],
    });

    expect(await Bun.file(join(cwdPath, ".studio/refs/imports/source/design.md")).exists()).toBe(false);
    await expect(Bun.file(join(chatContextRoot, ".studio/refs/imports/source/design.md")).text()).resolves.toBe(
      "# private reference",
    );
  });

  test("repeat chat-context seeding never follows a planted capability symlink", async () => {
    const cwdPath = join(root, "projects", randomUUID());
    const chatContextRoot = resolveChatContextRoot(cwdPath, "launch");
    const outside = join(root, "outside-capabilities");
    await mkdir(cwdPath, { recursive: true });
    await publishTestChatContext(cwdPath, "launch");
    await mkdir(outside);
    await seedWorkspace({
      taskId: randomUUID(),
      cwdPath,
      chatContextRoot,
    });

    await rm(join(chatContextRoot, ".claude", "skills"), { recursive: true, force: true });
    await symlink(outside, join(chatContextRoot, ".claude", "skills"), "dir");

    await expect(
      seedWorkspace({
        taskId: randomUUID(),
        cwdPath,
        chatContextRoot,
      }),
    ).rejects.toThrow();
    expect(await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: outside }))).toEqual([]);
  });

  test("chat-context manual-skill refresh never follows a planted skill symlink", async () => {
    const cwdPath = join(root, "projects", randomUUID());
    const chatContextRoot = resolveChatContextRoot(cwdPath, "launch");
    const outside = join(root, "outside-manual-skill");
    await mkdir(cwdPath, { recursive: true });
    await publishTestChatContext(cwdPath, "launch");
    await mkdir(outside);
    await seedWorkspace({
      taskId: randomUUID(),
      cwdPath,
      chatContextRoot,
    });

    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      await symlink(outside, join(chatContextRoot, providerDir, "skills", "private-skill"), "dir");
    }

    await expect(
      seedWorkspace({
        taskId: randomUUID(),
        cwdPath,
        chatContextRoot,
        skills: [{ slug: "private-skill", source: "test", files: [{ path: "SKILL.md", content: "# Trusted" }] }],
      }),
    ).rejects.toThrow();
    expect(await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: outside }))).toEqual([]);
  });

  test("is idempotent — second call does NOT overwrite existing files", async () => {
    const taskId = randomUUID();
    const first = await seedWorkspace({
      taskId,
      artifactsRoot: root,
      taskBrief: "v1",
    });
    await writeFile(join(first.cwdPath, "brief.md"), "user edited", "utf-8");

    const second = await seedWorkspace({
      taskId,
      artifactsRoot: root,
      taskBrief: "v2 should NOT clobber",
    });
    expect(second.seededFiles).toEqual(["workspace-seed.json"]);

    const briefBytes = await Bun.file(join(first.cwdPath, "brief.md")).text();
    expect(briefBytes).toBe("user edited");
  });

  test("omitting taskBrief / designMd skips seeding but still creates cwd + bucket dirs", async () => {
    const taskId = randomUUID();
    const r = await seedWorkspace({ taskId, artifactsRoot: root });
    expect(r.seededFiles).toEqual(["workspace-seed.json"]);
    // Bucket dirs exist.
    await listWorkspaceFiles(r.cwdPath); // should not throw
  });

  test("creates every directory promised by the fresh workspace prompt without attachments", async () => {
    const taskId = randomUUID();
    const { cwdPath } = await seedWorkspace({ taskId, artifactsRoot: root });
    const expectedDirectories = [
      "images",
      "videos",
      "references",
      ".studio/refs/project-files",
      ".studio/refs/generated-artifacts",
      ".studio/refs/references",
      "imports",
    ] as const;

    expect(WORKSPACE_PROMISED_DIRECTORIES).toEqual(expectedDirectories);
    for (const directory of expectedDirectories) {
      await access(join(cwdPath, directory), constants.F_OK);
    }
  });

  test("records skipped file provenance without writing unsafe files", async () => {
    const taskId = randomUUID();
    const r = await seedWorkspace({
      taskId,
      artifactsRoot: root,
      files: [
        { path: "references/ok.txt", source: "test:ok", content: "ok", mimeType: "text/plain" },
        { path: "../secret.env", source: "test:bad", skippedReason: "unsafe_relative_path" },
      ],
    });

    const paths = (await listWorkspaceFiles(r.cwdPath)).map((f) => f.path);
    expect(paths).toContain("references/ok.txt");
    expect(paths).not.toContain("secret.env");

    const seed = (await Bun.file(join(r.cwdPath, "workspace-seed.json")).json()) as {
      files: Array<{ path: string; skippedReason?: string }>;
    };
    expect(
      seed.files.some((file) => file.path === "../secret.env" && file.skippedReason === "unsafe_relative_path"),
    ).toBe(true);
  });

  test("records trusted host context descriptively without materializing it from manifest data", async () => {
    const taskId = randomUUID();
    const r = await seedWorkspace({
      taskId,
      artifactsRoot: root,
      hostContextProvenance: [
        {
          path: "brief.md",
          source: "task.brief",
          size: 5,
          mimeType: "text/markdown",
          checksumSha256: "a".repeat(64),
        },
      ],
    });

    expect((await listWorkspaceFiles(r.cwdPath)).map((file) => file.path)).not.toContain("brief.md");
    const manifest = (await Bun.file(join(r.cwdPath, "workspace-seed.json")).json()) as {
      files: Array<{
        path: string;
        source: string;
        size: number;
        mimeType: string;
        checksumSha256?: string;
      }>;
    };
    expect(manifest.files).toContainEqual({
      path: "brief.md",
      source: "task.brief",
      size: 5,
      mimeType: "text/markdown",
      checksumSha256: "a".repeat(64),
    });
  });
});

describe("listWorkspaceFiles", () => {
  test("aborts instead of returning a partial snapshot when the file cap is exceeded", async () => {
    await writeFile(join(root, "one.txt"), "1", "utf8");
    await writeFile(join(root, "two.txt"), "2", "utf8");

    await expect(listWorkspaceFiles(root, { maxFiles: 1 })).rejects.toEqual(new WorkspaceScanLimitError("files"));
  });

  test("aborts before descending beyond the configured depth", async () => {
    await mkdir(join(root, "one", "two"), { recursive: true });
    await writeFile(join(root, "one", "two", "deep.txt"), "deep", "utf8");

    await expect(listWorkspaceFiles(root, { maxDepth: 1 })).rejects.toEqual(new WorkspaceScanLimitError("depth"));
  });

  test("counts empty directories so wide directory fan-out cannot bypass scan bounds", async () => {
    await mkdir(join(root, "empty-one"));
    await mkdir(join(root, "empty-two"));

    await expect(listWorkspaceFiles(root, { maxEntries: 1 })).rejects.toEqual(new WorkspaceScanLimitError("entries"));
  });

  test("strict scans reject an unreadable root while default snapshots stay best-effort", async () => {
    const missingRoot = join(root, "missing");

    expect(await listWorkspaceFiles(missingRoot)).toEqual([]);
    await expect(listWorkspaceFiles(missingRoot, { requireComplete: true })).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  test("strict scans reject unreadable subtrees that default snapshots skip", async () => {
    if (typeof process.geteuid === "function" && process.geteuid() === 0) return;
    const cwdPath = join(root, "stat-failure");
    const unreadableDir = join(cwdPath, "unreadable");
    await mkdir(unreadableDir, { recursive: true });
    await writeFile(join(unreadableDir, "file.txt"), "content", "utf8");
    await chmod(unreadableDir, 0o400);

    try {
      expect(await listWorkspaceFiles(cwdPath)).toEqual([]);
      await expect(listWorkspaceFiles(cwdPath, { requireComplete: true })).rejects.toMatchObject({
        code: "EACCES",
      });
    } finally {
      await chmod(unreadableDir, 0o700);
    }
  });

  test("returns relative paths sorted lexicographically", async () => {
    const taskId = randomUUID();
    const { cwdPath } = await seedWorkspace({
      taskId,
      artifactsRoot: root,
      taskBrief: "b",
      designMd: "d",
    });
    await writeFile(join(cwdPath, "index.html"), "<html />", "utf-8");
    await writeFile(join(cwdPath, ".env"), "MODE=preview", "utf-8");
    await mkdir(join(cwdPath, "config"), { recursive: true });
    await writeFile(join(cwdPath, "config", ".npmrc"), "registry=https://registry.npmjs.org", "utf-8");
    await mkdir(join(cwdPath, "slides", "slide-01"), { recursive: true });
    await writeFile(join(cwdPath, "slides", "slide-01", "index.html"), "<html />", "utf-8");
    const files = await listWorkspaceFiles(cwdPath);
    const paths = files.map((f) => f.path);
    expect(paths).toEqual([...paths].sort((left, right) => left.localeCompare(right)));
    for (const path of [".env", "brief.md", "config/.npmrc", "design.md", "index.html", "slides/slide-01/index.html"]) {
      expect(paths).toContain(path);
    }
    for (const f of files) expect(f.size).toBeGreaterThanOrEqual(0);
  });

  test("keeps ordinary metadata, session-named files, and dependencies", async () => {
    const taskId = randomUUID();
    const { cwdPath } = await seedWorkspace({ taskId, artifactsRoot: root });
    await writeFile(join(cwdPath, ".session.jsonl"), "{}", "utf-8");
    await writeFile(join(cwdPath, ".DS_Store"), "", "utf-8");
    await mkdir(join(cwdPath, "node_modules", "x"), { recursive: true });
    await writeFile(join(cwdPath, "node_modules", "x", "y.js"), "x", "utf-8");
    await writeFile(join(cwdPath, "index.html"), "<html />", "utf-8");
    const paths = (await listWorkspaceFiles(cwdPath)).map((f) => f.path);
    expect(paths).toContain("index.html");
    expect(paths).toContain(".session.jsonl");
    expect(paths).toContain(".DS_Store");
    expect(paths).toContain("node_modules/x/y.js");
  });

  test("reports user dot-file byte sizes while excluding Studio-owned roots", async () => {
    const cwdPath = join(root, "projects", randomUUID());
    await mkdir(join(cwdPath, "nested"), { recursive: true });
    await writeFile(join(cwdPath, "empty.txt"), "");
    await writeFile(join(cwdPath, "ascii.txt"), "abc");
    await writeFile(join(cwdPath, "utf8.txt"), "é");
    await writeFile(join(cwdPath, "nested", "bytes.bin"), new Uint8Array([0, 255]));
    for (const privateDir of [".claude", ".codex", ".codex-home", ".context", ".cursor", ".opencode", ".somic"]) {
      await mkdir(join(cwdPath, privateDir, "private"), { recursive: true });
      await writeFile(join(cwdPath, privateDir, "private", "state.json"), "platform-state");
    }

    const expected = [
      ...[".claude", ".codex", ".codex-home", ".context", ".cursor", ".opencode", ".somic"].map((name) => ({
        path: `${name}/private/state.json`,
        size: 14,
      })),
      { path: "ascii.txt", size: 3 },
      { path: "empty.txt", size: 0 },
      { path: "nested/bytes.bin", size: 2 },
      { path: "utf8.txt", size: 2 },
    ].sort((left, right) => left.path.localeCompare(right.path));
    expect((await listWorkspaceFiles(cwdPath)).map(({ path, size }) => ({ path, size }))).toEqual(expected);

    const handle = await open(cwdPath, DIRECTORY_OPEN_FLAGS);
    try {
      expect((await listWorkspaceFilesAt(handle.fd)).map(({ path, size }) => ({ path, size }))).toEqual(expected);
    } finally {
      await handle.close();
    }
  });
});

describe("listWorkspaceFilesAt", () => {
  async function listRetained(
    cwdPath: string,
    requireComplete: boolean,
    dependencies: { listDirectoryNamesAt?: typeof listDirectoryNamesAt } = {},
  ): Promise<string[]> {
    const handle = await open(cwdPath, DIRECTORY_OPEN_FLAGS);
    try {
      return (await listWorkspaceFilesAt(handle.fd, { requireComplete }, dependencies)).map((file) => file.path);
    } finally {
      await handle.close();
    }
  }

  test("best-effort scans ignore symlinks and non-regular entries while strict scans fail closed", async () => {
    const cwdPath = join(root, "descriptor-list");
    await mkdir(join(cwdPath, ".git"), { recursive: true });
    await mkdir(join(cwdPath, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(cwdPath, "pages"), { recursive: true });
    await writeFile(join(cwdPath, ".hidden"), "hidden");
    await writeFile(join(cwdPath, ".git", "config"), "git");
    await writeFile(join(cwdPath, "node_modules", "pkg", "index.js"), "dependency");
    await writeFile(join(cwdPath, "pages", "about.html"), "visible");
    await symlink(join(cwdPath, "pages", "about.html"), join(cwdPath, "alias.html"));
    const fifoPath = join(cwdPath, "events.pipe");
    const fifo = Bun.spawnSync(["mkfifo", fifoPath]);
    if (fifo.exitCode !== 0) throw new Error(new TextDecoder().decode(fifo.stderr));

    expect(await listRetained(cwdPath, false)).toEqual([
      ".git/config",
      ".hidden",
      "node_modules/pkg/index.js",
      "pages/about.html",
    ]);
    await expect(listRetained(cwdPath, true)).rejects.toThrow("unsafe entry");
  });

  test("strict descriptor scans abort on an unreadable subtree while best-effort scans skip it", async () => {
    if (typeof process.geteuid === "function" && process.geteuid() === 0) return;
    const cwdPath = join(root, "descriptor-subtree-failure");
    const unreadableDir = join(cwdPath, "unreadable");
    await mkdir(unreadableDir, { recursive: true });
    await writeFile(join(cwdPath, "visible.txt"), "visible");
    await writeFile(join(unreadableDir, "private.txt"), "private");
    await chmod(unreadableDir, 0o000);

    try {
      expect(await listRetained(cwdPath, false)).toEqual(["visible.txt"]);
      await expect(listRetained(cwdPath, true)).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      await chmod(unreadableDir, 0o700);
    }
  });

  test("strict descriptor scans abort on an unreadable file stat while best-effort scans skip it", async () => {
    if (typeof process.geteuid === "function" && process.geteuid() === 0) return;
    const cwdPath = join(root, "descriptor-stat-failure");
    const unreadableFile = join(cwdPath, "private.txt");
    await mkdir(cwdPath, { recursive: true });
    await writeFile(join(cwdPath, "visible.txt"), "visible");
    await writeFile(unreadableFile, "private");
    await chmod(unreadableFile, 0o000);

    try {
      expect(await listRetained(cwdPath, false)).toEqual(["visible.txt"]);
      await expect(listRetained(cwdPath, true)).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      await chmod(unreadableFile, 0o600);
    }
  });

  test("strict scans abort when an enumerated subtree disappears while best-effort scans skip it", async () => {
    const cwdPath = join(root, "descriptor-subtree-race");
    const subtree = join(cwdPath, "pages");
    const parked = join(cwdPath, "pages-parked");
    await mkdir(subtree, { recursive: true });
    await writeFile(join(cwdPath, "visible.txt"), "visible");
    await writeFile(join(subtree, "about.html"), "about");

    function dependencies() {
      let injected = false;
      return {
        listDirectoryNamesAt: (directoryFd: number) => {
          const names = listDirectoryNamesAt(directoryFd);
          if (!injected && names.includes("pages")) {
            renameSync(subtree, parked);
            injected = true;
          }
          return names;
        },
      };
    }

    await expect(listRetained(cwdPath, true, dependencies())).rejects.toMatchObject({ code: "ENOENT" });
    renameSync(parked, subtree);
    expect(await listRetained(cwdPath, false, dependencies())).toEqual(["visible.txt"]);
    renameSync(parked, subtree);
  });

  test("strict scans abort when an enumerated file becomes a symlink", async () => {
    const cwdPath = join(root, "descriptor-leaf-race");
    const victim = join(cwdPath, "victim.txt");
    const parked = join(cwdPath, "victim-parked.txt");
    await mkdir(cwdPath, { recursive: true });
    await writeFile(victim, "victim");

    let injected = false;
    await expect(
      listRetained(cwdPath, true, {
        listDirectoryNamesAt: (directoryFd) => {
          const names = listDirectoryNamesAt(directoryFd);
          if (!injected && names.includes("victim.txt")) {
            renameSync(victim, parked);
            symlinkSync(parked, victim);
            injected = true;
          }
          return names;
        },
      }),
    ).rejects.toThrow("unsafe entry");
    expect(injected).toBe(true);
  });
});

describe("normalizeWorkspaceEventPath", () => {
  test("normalizes absolute paths inside the cwd to workspace-relative paths", () => {
    const cwd = join(root, "task-1");
    expect(normalizeWorkspaceEventPath(cwd, join(cwd, "pages", "about.html"))).toBe("pages/about.html");
  });

  test("keeps safe relative paths normalized", () => {
    const cwd = join(root, "task-1");
    expect(normalizeWorkspaceEventPath(cwd, "slides/slide-01/../slide-02/index.html")).toBe(
      "slides/slide-02/index.html",
    );
  });

  test("rejects paths that escape the cwd", () => {
    const cwd = join(root, "task-1");
    expect(normalizeWorkspaceEventPath(cwd, join(root, "outside.html"))).toBeNull();
    expect(normalizeWorkspaceEventPath(cwd, "../outside.html")).toBeNull();
  });

  test("rejects Studio roots while retaining ordinary project dot paths", () => {
    const cwd = join(root, "task-1");
    expect(normalizeWorkspaceEventPath(cwd, ".codex-home/session.json")).toBe(".codex-home/session.json");
    expect(normalizeWorkspaceEventPath(cwd, ".studio/refs/seed.md")).toBeNull();
    expect(normalizeWorkspaceEventPath(cwd, "node_modules/pkg/index.js")).toBe("node_modules/pkg/index.js");
    expect(normalizeWorkspaceEventPath(cwd, ".env")).toBe(".env");
    expect(normalizeWorkspaceEventPath(cwd, "config/.npmrc")).toBe("config/.npmrc");
  });
});

describe("isDirectoryFdTemporaryName", () => {
  test("matches only the save temp-name shape", () => {
    expect(isDirectoryFdTemporaryName(`.somic-write-${randomUUID()}.tmp`)).toBe(true);
    expect(isDirectoryFdTemporaryName(`.somic-restore-${randomUUID()}.tmp`)).toBe(true);
    expect(isDirectoryFdTemporaryName(`.somic-remove-${randomUUID()}.tmp`)).toBe(true);
    expect(isDirectoryFdTemporaryName(".somic-remove-notes.tmp")).toBe(false);
    expect(isDirectoryFdTemporaryName("scratch.tmp")).toBe(false);
    expect(isDirectoryFdTemporaryName(`.somic-write-${randomUUID()}.tmp.html`)).toBe(false);
  });
});
