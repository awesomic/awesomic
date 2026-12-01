import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isIgnoredWorkspacePath } from "@/agent/workspace.ts";
import {
  compileWorkspaceIgnoreEntries,
  NO_WORKSPACE_IGNORE_RULES,
  type WorkspaceIgnoreRules,
  workspaceIgnoreScannerArgs,
} from "@/agent/workspace-ignore-rules.ts";
import { MAX_BRIDGE_DIRECTORIES, MAX_BRIDGE_FILES, MAX_BRIDGE_TOTAL_BYTES } from "../bridge-limits.ts";
import { isWorkspacePullPathAllowed, parseWorkspacePullManifestEntries } from "../file-bridge.ts";
import {
  MAX_WORKSPACE_PULL_MANIFEST_BYTES,
  MAX_WORKSPACE_PULL_MANIFEST_ENTRIES,
  WORKSPACE_PULL_ARCHIVE_SCRIPT,
} from "../workspace-pull-archive-script.ts";
import {
  WORKSPACE_PULL_METADATA_SCRIPT,
  WORKSPACE_PULL_METADATA_SHELL_ARG,
} from "../workspace-pull-metadata-script.ts";

const sha256 = (content: string) => createHash("sha256").update(content).digest("hex");

test("project pull refuses scratch inside the scanned root without hiding user pull-named files", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-pull-scratch-root-"));
  const prefix = join(root, `.somic-pull-${randomUUID().replaceAll("-", "")}`);
  const scratchPaths = ["scan", "list", "tar", "directories", "manifest"].map((suffix) => `${prefix}.${suffix}`);
  try {
    await writeFile(join(root, ".somic-pull-user.txt"), "user file");
    const shell = Bun.spawn(
      [
        "bash",
        "-c",
        WORKSPACE_PULL_ARCHIVE_SCRIPT,
        "workspace-pull",
        ...scratchPaths,
        "project",
        String(MAX_BRIDGE_FILES),
        String(MAX_BRIDGE_TOTAL_BYTES),
        String(MAX_WORKSPACE_PULL_MANIFEST_ENTRIES),
        String(MAX_WORKSPACE_PULL_MANIFEST_BYTES),
      ],
      { cwd: root, stderr: "pipe", stdout: "pipe" },
    );
    expect(await shell.exited).not.toBe(0);
    expect(await readdir(root)).toEqual([".somic-pull-user.txt"]);
    expect((await runWorkspacePullArchive(root, "project")).manifestPaths).toContain(".somic-pull-user.txt");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function runWorkspacePullCommand(
  root: string,
  rootKind: "project" | "task_project" | "chat_context",
  projectIgnore: WorkspaceIgnoreRules = NO_WORKSPACE_IGNORE_RULES,
) {
  const prefix = join(tmpdir(), `.somic-pull-${randomUUID().replaceAll("-", "")}`);
  const scratchPaths = ["scan", "list", "tar", "directories", "manifest"].map((suffix) => `${prefix}.${suffix}`);
  // Positions 11-18 (baseline and pagination) are empty; the project's rules
  // follow them exactly as the production caller appends them.
  const ruleArgs =
    projectIgnore.length > 0
      ? ["", "", "", "", "0", "0", "0", "none", ...workspaceIgnoreScannerArgs(projectIgnore)]
      : [];
  try {
    const shell = Bun.spawn(
      [
        "bash",
        "-c",
        WORKSPACE_PULL_ARCHIVE_SCRIPT,
        "workspace-pull",
        ...scratchPaths,
        rootKind,
        String(MAX_BRIDGE_FILES),
        String(MAX_BRIDGE_TOTAL_BYTES),
        String(MAX_WORKSPACE_PULL_MANIFEST_ENTRIES),
        String(MAX_WORKSPACE_PULL_MANIFEST_BYTES),
        ...ruleArgs,
      ],
      { cwd: root, stderr: "pipe", stdout: "pipe" },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      shell.exited,
      new Response(shell.stdout).text(),
      new Response(shell.stderr).text(),
    ]);
    expect(exitCode, stderr).toBe(0);
    const manifest = await readFile(`${prefix}.manifest`);
    const archiveListingProcess = Bun.spawn(["tar", "-tf", `${prefix}.tar`], {
      cwd: root,
      stderr: "pipe",
      stdout: "pipe",
    });
    const [archiveExitCode, archiveStdout, archiveStderr] = await Promise.all([
      archiveListingProcess.exited,
      new Response(archiveListingProcess.stdout).text(),
      new Response(archiveListingProcess.stderr).text(),
    ]);
    expect(archiveExitCode, archiveStderr).toBe(0);
    return { manifest, stdout, archiveStdout };
  } finally {
    await Promise.all(scratchPaths.map((path) => rm(path, { force: true })));
  }
}

async function runWorkspacePullArchive(
  root: string,
  rootKind: "project" | "task_project" | "chat_context",
  projectIgnore: WorkspaceIgnoreRules = NO_WORKSPACE_IGNORE_RULES,
) {
  const { manifest, stdout, archiveStdout } = await runWorkspacePullCommand(root, rootKind, projectIgnore);

  const productionParseResult = parseWorkspacePullManifestEntries(manifest, rootKind, projectIgnore);
  expect(productionParseResult.ok).toBe(true);
  if (!productionParseResult.ok) throw new Error(productionParseResult.reason);
  return {
    metadata: JSON.parse(stdout) as { manifestComplete: boolean },
    manifestPaths: new Set(productionParseResult.entries.map((entry) => entry.path)),
    archivePaths: new Set(
      archiveStdout
        .split("\n")
        .filter(Boolean)
        .map((path) => (path.endsWith("/") ? path.slice(0, -1) : path)),
    ),
  };
}

test("streams one Bun metadata pass while preserving path-safe manifest records", async () => {
  if (process.platform !== "linux") return;
  const root = await mkdtemp(join(tmpdir(), "bridge-streamed-enumeration-"));
  const scratchPrefix = join(tmpdir(), `.somic-pull-${randomUUID().replaceAll("-", "")}`);
  const scratchPaths = ["scan", "list", "tar", "directories", "manifest"].map((suffix) => `${scratchPrefix}.${suffix}`);
  const fakeBin = await mkdtemp(join(tmpdir(), "bridge-streamed-tools-"));
  const bunCount = join(fakeBin, "bun-count");
  const paths = [
    ...Array.from({ length: 600 }, (_, index) => `file-${String(index).padStart(4, "0")}.txt`),
    "-leading-dash.txt",
    "line\nbreak.txt",
    "space name.txt",
    "unicodé.txt",
  ];
  await Promise.all(paths.map((path, index) => writeFile(join(root, path), `content-${index}`)));
  const invalidUtf8Name = Buffer.from([0x66, 0x6f, 0x80, 0x2e, 0x62, 0x69, 0x6e]);
  const invalidUtf8Content = Buffer.from([0, 1, 2, 255]);
  await writeFile(Buffer.concat([Buffer.from(`${root}/`), invalidUtf8Name]), invalidUtf8Content);
  await writeFile(
    join(fakeBin, "bun"),
    `#!/bin/sh
count=0
if [ -f "${bunCount}" ]; then count=$(/bin/cat "${bunCount}"); fi
count=$((count + 1))
printf '%s' "$count" > "${bunCount}"
exec "${process.execPath}" "$@"
`,
  );
  await chmod(join(fakeBin, "bun"), 0o755);
  const shell = Bun.spawn(
    [
      "bash",
      "-c",
      WORKSPACE_PULL_ARCHIVE_SCRIPT,
      "workspace-pull",
      ...scratchPaths,
      "project",
      String(MAX_BRIDGE_FILES),
      String(MAX_BRIDGE_TOTAL_BYTES),
      String(MAX_WORKSPACE_PULL_MANIFEST_ENTRIES),
      String(MAX_WORKSPACE_PULL_MANIFEST_BYTES),
    ],
    { cwd: root, env: { ...process.env, PATH: `${fakeBin}:/usr/bin:/bin` }, stderr: "pipe", stdout: "pipe" },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    shell.exited,
    new Response(shell.stdout).text(),
    new Response(shell.stderr).text(),
  ]);

  expect(exitCode, stderr).toBe(0);
  const metadata = JSON.parse(stdout) as {
    version: number;
    archivePath: string;
    archiveBytes: number;
    manifestPath: string;
    manifestBytes: number;
    manifestCount: number;
    manifestComplete: boolean;
    manifestEntryCap: number;
    manifestBytesCap: number;
    selectedCount: number;
    selectedBytes: number;
    selectionComplete: boolean;
    oversized: number;
    fileCountCap: number;
    totalCap: number;
    hashAlgorithm: string | null;
    manifestDigestComplete: boolean;
  };
  expect(metadata).toMatchObject({
    version: 4,
    archivePath: scratchPaths[2],
    manifestPath: scratchPaths[4],
    manifestComplete: true,
    manifestEntryCap: 0,
    manifestBytesCap: 0,
    selectionComplete: true,
    oversized: 0,
    fileCountCap: 0,
    totalCap: 0,
    hashAlgorithm: "sha256sum",
    manifestDigestComplete: true,
  });
  const manifest = await readFile(`${scratchPrefix}.manifest`);
  const fields = manifest.toString("utf8").split("\0");
  fields.pop();
  expect(fields.length % 3).toBe(0);
  const manifestRecords = Array.from({ length: fields.length / 3 }, (_, index) =>
    fields.slice(index * 3, index * 3 + 3),
  );
  expect(metadata.manifestBytes).toBe(manifest.byteLength);
  expect(metadata.manifestCount).toBe(manifestRecords.length);
  expect(metadata.selectedCount).toBe(manifestRecords.length);
  expect(metadata.selectedBytes).toBe(manifestRecords.reduce((total, [, size]) => total + Number(size), 0));
  const archive = await readFile(`${scratchPrefix}.tar`);
  expect(metadata.archiveBytes).toBe(archive.byteLength);
  expect(metadata.archiveBytes).toBeGreaterThanOrEqual(metadata.selectedBytes);
  for (const specialPath of paths.slice(-4)) {
    const sourceIndex = paths.indexOf(specialPath);
    const manifestIndex = fields.indexOf(specialPath);
    expect(manifestIndex).toBeGreaterThanOrEqual(0);
    expect(fields.slice(manifestIndex, manifestIndex + 3)).toEqual([
      specialPath,
      String(Buffer.byteLength(`content-${sourceIndex}`)),
      sha256(`content-${sourceIndex}`),
    ]);
  }
  const invalidUtf8Record = Buffer.concat([
    invalidUtf8Name,
    Buffer.from(
      `\0${invalidUtf8Content.byteLength}\0${createHash("sha256").update(invalidUtf8Content).digest("hex")}\0`,
    ),
  ]);
  expect(manifest.indexOf(invalidUtf8Record)).toBeGreaterThanOrEqual(0);
  expect(await readFile(bunCount, "utf8")).toBe("1");
  await Promise.all(scratchPaths.map((path) => rm(path, { force: true })));
});

test("keeps the metadata script free of the single quote that wraps it into one shell argument", () => {
  // The script is embedded as `'...'`, so a single quote anywhere inside it
  // would close that argument and splice the remainder into the shell command.
  expect(WORKSPACE_PULL_METADATA_SCRIPT).not.toInclude("'");
  expect(WORKSPACE_PULL_METADATA_SHELL_ARG).toBe(`'${WORKSPACE_PULL_METADATA_SCRIPT}'`);
  expect(WORKSPACE_PULL_ARCHIVE_SCRIPT).toInclude(WORKSPACE_PULL_METADATA_SHELL_ARG);
  expect(WORKSPACE_PULL_ARCHIVE_SCRIPT).toInclude(`-ge ${MAX_BRIDGE_DIRECTORIES}`);
});

test("with no project ignore list, generated build output travels like any other file, in both walks", async () => {
  if (process.platform !== "linux") return;
  const root = await mkdtemp(join(tmpdir(), "bridge-build-cache-carry-"));
  const scratchPrefix = join(tmpdir(), `.somic-pull-${randomUUID().replaceAll("-", "")}`);
  const scratchPaths = ["scan", "list", "tar", "directories", "manifest"].map((suffix) => `${scratchPrefix}.${suffix}`);
  // With no ignore list, the project scan carries every file, including paths
  // that once had a built-in exclusion and generated build output.
  const keptFiles = [
    ".somic-thin-prompt",
    "node_modules/pkg/index.js",
    "apps/web/node_modules/pkg/index.js",
    ".DS_Store",
    ".cache/build.bin",
    ".next/cache/webpack/client/0.pack",
    ".next/cache/config.json",
    "apps/web/.nuxt/cache/build.json",
    ".next/static/build-id/app.js",
    ".next/server/app/page.html",
    "apps/web/.nuxt/dist/server.mjs",
    "cache/user-owned.json",
    "src/cache/index.ts",
    "out/index.html",
    "out/_next/static/chunks/main.js",
  ];
  for (const path of keptFiles) {
    await mkdir(join(root, dirname(path)), { recursive: true });
    await writeFile(join(root, path), `content-${path}`);
  }

  const shell = Bun.spawn(
    [
      "bash",
      "-c",
      WORKSPACE_PULL_ARCHIVE_SCRIPT,
      "workspace-pull",
      ...scratchPaths,
      "project",
      String(MAX_BRIDGE_FILES),
      String(MAX_BRIDGE_TOTAL_BYTES),
      String(MAX_WORKSPACE_PULL_MANIFEST_ENTRIES),
      String(MAX_WORKSPACE_PULL_MANIFEST_BYTES),
    ],
    { cwd: root, stderr: "pipe", stdout: "pipe" },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    shell.exited,
    new Response(shell.stdout).text(),
    new Response(shell.stderr).text(),
  ]);
  expect(exitCode, stderr).toBe(0);
  const metadata = JSON.parse(stdout) as { manifestComplete: boolean };
  expect(metadata.manifestComplete).toBe(true);

  const manifest = await readFile(`${scratchPrefix}.manifest`);
  // The original failure: the walk listed `.next/cache/*`, the host validator
  // refused it, and the whole batch — the user's source included — was dropped.
  expect(parseWorkspacePullManifestEntries(manifest, "project")).toMatchObject({ ok: true });
  const fields = manifest.toString("utf8").split("\0");
  fields.pop();
  const manifestPaths = new Set(Array.from({ length: fields.length / 3 }, (_, index) => fields[index * 3] as string));
  for (const path of keptFiles) expect(manifestPaths).toContain(path);

  // The directory walk is a SEPARATE find whose output is tarred alongside the
  // files, so it must carry the same cache directories the file walk does.
  const archive = await readFile(`${scratchPrefix}.tar`);
  const archivePaths = new Set<string>();
  for (let offset = 0; offset + 512 <= archive.byteLength; offset += 512) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const nameField = header.subarray(0, 100);
    const nul = nameField.indexOf(0);
    const name = nameField.subarray(0, nul === -1 ? nameField.byteLength : nul).toString("utf8");
    if (!name) break;
    archivePaths.add(name.endsWith("/") ? name.slice(0, -1) : name);
    const size = Number.parseInt(header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim() || "0", 8);
    offset += Math.ceil(size / 512) * 512;
  }
  for (const path of [
    "node_modules",
    "apps/web/node_modules",
    ".cache",
    ".next/cache",
    ".next/cache/webpack",
    "apps/web/.nuxt/cache",
    ".next/static",
    "cache",
    "out/_next",
    "src/cache",
    ...keptFiles,
  ]) {
    expect(archivePaths).toContain(path);
  }
  await Promise.all(scratchPaths.map((path) => rm(path, { force: true })));
});

test("the project scanner emits only paths admitted by the production validator", async () => {
  if (process.platform !== "linux") return;
  const root = await mkdtemp(join(tmpdir(), "bridge-project-policy-parity-"));
  const writeFixture = async (path: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), path);
  };

  const formerlyIgnoredNames = [
    ".git",
    ".claude",
    ".codex",
    ".context",
    ".cursor",
    ".opencode",
    ".session.jsonl",
    ".claude.lock",
    ".somic-thin-directory",
  ];
  for (const name of formerlyIgnoredNames) {
    await writeFixture(`ignored-directories/${name}/descendant.txt`);
    await mkdir(join(root, "empty-ignored-directories", name), { recursive: true });
    await writeFixture(`ignored-regular-files/${name}`);
  }
  const keptFiles = [
    ".next/cache/webpack/client/0.pack",
    "apps/web/.next/cache/images/image.webp",
    ".nuxt/cache/build.json",
    ".next/static/build-id/app.js",
    ".next/server/app/page.html",
    ".nuxt/dist/server.mjs",
    "cache/user-owned.json",
    "src/cache/index.ts",
    "out/index.html",
    "out/_next/static/chunks/main.js",
    ".private/setting.txt",
    ".well-known/security.txt",
    ".studio/refs/assets/reference.txt",
  ];
  for (const path of keptFiles) await writeFixture(path);

  await writeFixture(".studio/refs/files/node_modules");
  await writeFixture(".studio/refs/node_modules/hidden.txt");
  await writeFixture(".studio/refs/.hidden.txt");

  const { archivePaths, manifestPaths, metadata } = await runWorkspacePullArchive(root, "project");
  expect(metadata.manifestComplete).toBe(true);

  for (const path of [
    ...keptFiles,
    ".studio/refs/files/node_modules",
    ".studio/refs/node_modules/hidden.txt",
    ".studio/refs/.hidden.txt",
  ]) {
    expect(manifestPaths).toContain(path);
  }

  for (const name of formerlyIgnoredNames) {
    expect(archivePaths).toContain(`ignored-directories/${name}`);
    expect(archivePaths).toContain(`empty-ignored-directories/${name}`);
  }
  for (const path of [".next/cache", "apps/web/.next/cache", ".nuxt/cache"]) expect(archivePaths).toContain(path);
});

test.each([
  ["backslash", "invalid\\path.txt"],
  // Any depth is a valid path; one longer than a sandbox root can hold is not.
  ["over-long", `${Array.from({ length: 18 }, (_, index) => `${index}`.padStart(200, "x")).join("/")}/file.txt`],
] as const)("the scanner fails closed instead of hiding a structurally invalid %s path", async (_name, path) => {
  if (process.platform !== "linux") return;
  const root = await mkdtemp(join(tmpdir(), "bridge-project-invalid-path-"));
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), "unsafe");

  const { manifest, stdout } = await runWorkspacePullCommand(root, "project");

  expect(JSON.parse(stdout)).toMatchObject({ manifestComplete: true });
  expect(parseWorkspacePullManifestEntries(manifest, "project")).toEqual({
    ok: false,
    reason: "manifest_path_disallowed",
  });
});

test("task-project and chat-context exception scans preserve their named policy exceptions", async () => {
  if (process.platform !== "linux") return;
  const taskRoot = await mkdtemp(join(tmpdir(), "bridge-task-project-policy-parity-"));
  const writeTaskFixture = async (path: string) => {
    await mkdir(dirname(join(taskRoot, path)), { recursive: true });
    await writeFile(join(taskRoot, path), path);
  };
  await writeTaskFixture(".somic-provider-state/provider/config.json");
  await writeTaskFixture(".somic-provider-state/files/node_modules");
  await writeTaskFixture(".somic-provider-state/node_modules/hidden.txt");

  const taskPull = await runWorkspacePullArchive(taskRoot, "task_project");
  expect(taskPull.manifestPaths).toContain(".somic-provider-state/provider/config.json");
  for (const path of [".somic-provider-state/files/node_modules", ".somic-provider-state/node_modules/hidden.txt"]) {
    expect(taskPull.manifestPaths).toContain(path);
  }

  const contextRoot = await mkdtemp(join(tmpdir(), "bridge-chat-context-policy-parity-"));
  const writeContextFixture = async (path: string) => {
    await mkdir(dirname(join(contextRoot, path)), { recursive: true });
    await writeFile(join(contextRoot, path), path);
  };
  await writeContextFixture(".codex/session.json");
  await writeContextFixture("files/node_modules");
  await writeContextFixture("node_modules/hidden.txt");

  const contextPull = await runWorkspacePullArchive(contextRoot, "chat_context");
  expect(contextPull.manifestPaths).toContain(".codex/session.json");
  for (const path of ["files/node_modules", "node_modules/hidden.txt"]) {
    expect(contextPull.manifestPaths).not.toContain(path);
  }
});

test("the scanner names no framework: without a project list, build output is an ordinary path", () => {
  expect(WORKSPACE_PULL_ARCHIVE_SCRIPT).not.toInclude(".next");
  expect(WORKSPACE_PULL_ARCHIVE_SCRIPT).not.toInclude(".nuxt");
  for (const path of [".next/cache/webpack/0.pack", "apps/web/.nuxt/cache/build.json", "out/_next/static/main.js"]) {
    expect(isIgnoredWorkspacePath(path)).toBe(false);
  }
});

test("canonical project scanner carries formerly built-in ignored user paths", async () => {
  if (process.platform !== "linux") return;
  const root = await mkdtemp(join(tmpdir(), "bridge-canonical-dot-paths-"));
  const paths = [
    ".git/config",
    ".claude/settings.json",
    ".codex/session.json",
    ".session.jsonl",
    "nested/.context/notes.md",
  ];
  for (const path of paths) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), path);
  }
  for (const path of [".studio/refs/seed.md", ".somic-pull-123", ".somic-thin-prompt-123"]) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), path);
  }
  const pulled = await runWorkspacePullArchive(root, "project");
  for (const path of paths) expect(pulled.manifestPaths).toContain(path);
  for (const path of [".somic-pull-123", ".somic-thin-prompt-123"]) {
    expect(pulled.manifestPaths).toContain(path);
  }
  const ignored = compileWorkspaceIgnoreEntries([".git/", ".claude/"], []).rules;
  const configured = await runWorkspacePullArchive(root, "project", ignored);
  expect(configured.manifestPaths).not.toContain(".git/config");
  expect(configured.manifestPaths).not.toContain(".claude/settings.json");
  expect(configured.manifestPaths).toContain(".codex/session.json");
});

const STAGING_NAMES = new Set([".scan", ".list", ".archive", ".directories", ".manifest"]);

async function listTree(root: string): Promise<{ files: string[]; directories: string[] }> {
  const files: string[] = [];
  const directories: string[] = [];
  async function walk(relative: string): Promise<void> {
    for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (STAGING_NAMES.has(path)) continue;
      if (entry.isDirectory()) {
        directories.push(path);
        await walk(path);
      } else if (entry.isFile()) {
        files.push(path);
      }
    }
  }
  await walk("");
  return { files, directories };
}

describe("the project's ignore list", () => {
  const projectIgnore = compileWorkspaceIgnoreEntries(
    [
      ".next",
      "vendor/",
      "*.log",
      "/tmp/cache",
      "docs/generated",
      "-dash",
      "ünï*",
      ".env.*.local",
      "space dir",
      "it's",
      "**/__generated__",
      "/dist/",
    ],
    ["somic.runtime.json"],
  ).rules;
  const treeFiles = [
    ".next/cache/webpack/0.pack",
    ".next/server/app/page.html",
    "apps/web/.next/static/app.js",
    "vendor/autoload.php",
    "packages/api/vendor/lib/a.php",
    "other/vendor",
    "dist/app.js",
    "src/dist",
    "logs/debug.log",
    ".log",
    "notes/a.log.txt",
    "tmp/cache/x.bin",
    "tmp/cachex/y.bin",
    "app/tmp/cache/z.bin",
    "docs/generated/api.md",
    "docs/guide.md",
    "-dash/file.txt",
    "ünïcode-cache/f.txt",
    "unicode/f.txt",
    ".env.production.local",
    ".env.local",
    "space dir/x.txt",
    "it's/quoted.txt",
    "src/__generated__/types.ts",
    "out/index.html",
    "out/_next/static/chunks/main.js",
    ".private/setting.txt",
    "somic.runtime.json",
    ".studio/refs/debug.log",
    "src/index.ts",
  ];
  const emptyDirectories = ["empty/.next", "empty/vendor", "empty/kept", "tmp/cache/deeper/empty"];

  async function buildTree(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "bridge-project-ignore-parity-"));
    for (const path of treeFiles) {
      await mkdir(join(root, dirname(path)), { recursive: true });
      await writeFile(join(root, path), `content-${path}`);
    }
    for (const path of emptyDirectories) await mkdir(join(root, path), { recursive: true });
    return root;
  }

  test("the scanner and the host reach the same verdict for every file and every folder", async () => {
    if (process.platform !== "linux") return;
    const root = await buildTree();
    const { archivePaths, manifestPaths, metadata } = await runWorkspacePullArchive(root, "project", projectIgnore);
    expect(metadata.manifestComplete).toBe(true);

    const tree = await listTree(root);
    const fileDisagreements = tree.files.filter(
      (path) => manifestPaths.has(path) !== isWorkspacePullPathAllowed(path, "project", projectIgnore),
    );
    const directoryDisagreements = tree.directories.filter(
      (path) => archivePaths.has(path) !== !isIgnoredWorkspacePath(path, projectIgnore, true),
    );
    expect(fileDisagreements).toEqual([]);
    expect(directoryDisagreements).toEqual([]);

    // And the verdicts are the intended ones, not merely equal.
    for (const path of [
      ".next/cache/webpack/0.pack",
      "apps/web/.next/static/app.js",
      "packages/api/vendor/lib/a.php",
      "dist/app.js",
      "logs/debug.log",
      ".log",
      "tmp/cache/x.bin",
      "docs/generated/api.md",
      "-dash/file.txt",
      "ünïcode-cache/f.txt",
      ".env.production.local",
      "space dir/x.txt",
      "it's/quoted.txt",
      "src/__generated__/types.ts",
    ]) {
      expect(manifestPaths).not.toContain(path);
    }
    for (const path of [
      // `vendor/` and `/dist/` name folders: a FILE with that name is the user's.
      "other/vendor",
      "src/dist",
      "notes/a.log.txt",
      "tmp/cachex/y.bin",
      "app/tmp/cache/z.bin",
      "docs/guide.md",
      "unicode/f.txt",
      ".env.local",
      "out/index.html",
      "out/_next/static/chunks/main.js",
      ".private/setting.txt",
      "somic.runtime.json",
      "src/index.ts",
    ]) {
      expect(manifestPaths).toContain(path);
    }
    // The project's `*.log` rule also applies under user-created dot folders.
    expect(manifestPaths).not.toContain(".studio/refs/debug.log");
    for (const path of ["empty/.next", "empty/vendor", ".next", "vendor", "tmp/cache", "dist"]) {
      expect(archivePaths).not.toContain(path);
    }
    expect(archivePaths).toContain("empty/kept");
  });

  test("real scanner carries every path kept by ordered negation", async () => {
    if (process.platform !== "linux") return;
    const root = await mkdtemp(join(tmpdir(), "bridge-project-ignore-negation-"));
    const files = ["keep.txt", "n01.txt", "abc/x", "abd/x", "a/b", "build/keep.txt", "build/other.txt"];
    for (const path of files) {
      await mkdir(join(root, dirname(path)), { recursive: true });
      await writeFile(join(root, path), path);
    }
    for (const entries of [
      ["*.txt", "!keep.txt"],
      ["a*", "!abc"],
      ["/a/b", "!a"],
    ] as const) {
      const rules = compileWorkspaceIgnoreEntries(entries, ["somic.runtime.json"]).rules;
      const { manifest } = await runWorkspacePullCommand(root, "project", rules);
      const fields = manifest.toString("utf8").split("\0");
      fields.pop();
      const manifestPaths = new Set(
        Array.from({ length: fields.length / 3 }, (_, index) => fields[index * 3] as string),
      );
      for (const path of files) {
        if (!isIgnoredWorkspacePath(path, rules, false)) {
          expect(manifestPaths).toContain(path);
        }
      }
    }
    await rm(root, { recursive: true, force: true });
  });

  test("production manifest parsing drops host-ignored scanner extras without rejecting the pull", async () => {
    if (process.platform !== "linux") return;
    const root = await mkdtemp(join(tmpdir(), "bridge-project-ignore-host-filter-"));
    try {
      await Promise.all([writeFile(join(root, "keep.txt"), "kept"), writeFile(join(root, "n01.txt"), "ignored")]);
      const rules = compileWorkspaceIgnoreEntries(["*.txt", "!keep.txt"], ["somic.runtime.json"]).rules;
      const { manifest } = await runWorkspacePullCommand(root, "project", rules);

      const parsed = parseWorkspacePullManifestEntries(manifest, "project", rules);
      expect(parsed).toMatchObject({ ok: true, entries: [{ path: "keep.txt" }] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an ignored folder is pruned by find itself, so it is never walked or hashed", async () => {
    if (process.platform !== "linux") return;
    const root = await buildTree();
    const { manifestPaths } = await runWorkspacePullArchive(root, "project", projectIgnore);
    const expected = (await listTree(root)).files.filter((path) =>
      isWorkspacePullPathAllowed(path, "project", projectIgnore),
    );
    // This harness names its staging files `.scan`/`.list`/…; production uses
    // the built-in-ignored `.somic-pull-` prefix. Only the project's files count.
    expect(
      [...manifestPaths].filter((path) => !STAGING_NAMES.has(path.split(".").slice(0, 2).join("."))).sort(),
    ).toEqual(expected.sort());
    // An unreadable ignored folder proves the walk never entered it: find
    // would report a permission error and the scan would fail closed.
    const locked = await buildTree();
    await chmod(join(locked, ".next/cache"), 0o000);
    try {
      const { stdout } = await runWorkspacePullCommand(locked, "project", projectIgnore);
      expect(JSON.parse(stdout)).toMatchObject({ manifestComplete: true });
    } finally {
      await chmod(join(locked, ".next/cache"), 0o755);
    }
  });

  test("without the list the same tree carries every one of those paths", async () => {
    if (process.platform !== "linux") return;
    const root = await buildTree();
    const { manifestPaths } = await runWorkspacePullArchive(root, "project");
    for (const path of [".next/cache/webpack/0.pack", "vendor/autoload.php", "logs/debug.log", "tmp/cache/x.bin"]) {
      expect(manifestPaths).toContain(path);
    }
  });

  test("rules reach find as data: shell syntax in an entry is never executed", async () => {
    if (process.platform !== "linux") return;
    const root = await mkdtemp(join(tmpdir(), "bridge-project-ignore-injection-"));
    const hostile = [
      "$(touch pwned-1)",
      "`touch pwned-2`",
      "a;touch pwned-3",
      "x' -o -name 'src",
      '"; touch pwned-4; "',
    ];
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src/index.ts"), "kept");
    await writeFile(join(root, hostile[0] as string), "ignored literally");
    const rules = compileWorkspaceIgnoreEntries(hostile, []).rules;
    expect(rules).toHaveLength(hostile.length);

    const { manifestPaths } = await runWorkspacePullArchive(root, "project", rules);

    expect((await readdir(root)).filter((name) => name.startsWith("pwned"))).toEqual([]);
    expect(manifestPaths).toContain("src/index.ts");
    expect(manifestPaths).not.toContain(hostile[0]);
  });

  test("a malformed rule argument fails the scan closed instead of being guessed at", async () => {
    if (process.platform !== "linux") return;
    const root = await mkdtemp(join(tmpdir(), "bridge-project-ignore-malformed-"));
    await writeFile(join(root, "index.html"), "kept");
    const shell = Bun.spawn(
      [
        "bash",
        "-c",
        WORKSPACE_PULL_ARCHIVE_SCRIPT,
        "workspace-pull",
        ".scan",
        ".list",
        ".archive",
        ".directories",
        ".manifest",
        "project",
        String(MAX_BRIDGE_FILES),
        String(MAX_BRIDGE_TOTAL_BYTES),
        String(MAX_WORKSPACE_PULL_MANIFEST_ENTRIES),
        String(MAX_WORKSPACE_PULL_MANIFEST_BYTES),
        "",
        "",
        "",
        "",
        "0",
        "0",
        "0",
        "none",
        "-name *",
      ],
      { cwd: root, stderr: "pipe", stdout: "pipe" },
    );
    expect(await shell.exited).not.toBe(0);
  });
});

describe("the archive never follows a link swapped in after the scan", () => {
  // The pull runs as root over a tree the chat can change while it is hashed.
  // A `bun` shim swaps `dir` for a link to another chat's login folder right
  // after the scan, before the metadata pass and the archive step.
  test.skipIf(!Bun.which("python3"))("a folder swapped for a link fails the pull and archives no login", async () => {
    const base = await mkdtemp(join(tmpdir(), "bridge-pull-swap-"));
    const root = join(base, "context");
    const secret = join(base, "awesomic-provider-auth", "other-session");
    const shimBin = join(base, "bin");
    const prefix = join(base, `.somic-pull-${randomUUID().replaceAll("-", "")}`);
    const scratchPaths = ["scan", "list", "tar", "directories", "manifest"].map((suffix) => `${prefix}.${suffix}`);
    try {
      await mkdir(join(root, "dir"), { recursive: true });
      await writeFile(join(root, "dir", "auth.json"), "decoy-of-same-name");
      await mkdir(secret, { recursive: true });
      await writeFile(join(secret, "auth.json"), "other chat token");
      await mkdir(shimBin);
      const shim = join(shimBin, "bun");
      await writeFile(
        shim,
        [
          "#!/bin/bash",
          `if [ ! -e "${base}/swapped" ]; then : > "${base}/swapped"; rm -rf "${root}/dir"; ln -s "${secret}" "${root}/dir"; fi`,
          `exec "${process.execPath}" "$@"`,
        ].join("\n"),
      );
      await chmod(shim, 0o755);
      const shell = Bun.spawn(
        [
          "bash",
          "-c",
          WORKSPACE_PULL_ARCHIVE_SCRIPT,
          "workspace-pull",
          ...scratchPaths,
          "chat_context",
          String(MAX_BRIDGE_FILES),
          String(MAX_BRIDGE_TOTAL_BYTES),
          String(MAX_WORKSPACE_PULL_MANIFEST_ENTRIES),
          String(MAX_WORKSPACE_PULL_MANIFEST_BYTES),
        ],
        { cwd: root, stderr: "pipe", stdout: "pipe", env: { PATH: `${shimBin}:${process.env.PATH ?? ""}` } },
      );
      expect(await shell.exited).not.toBe(0);
      expect(await readdir(base)).not.toContain(`${prefix.slice(base.length + 1)}.tar`);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
