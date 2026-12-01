import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDuplicatablePath } from "../duplicate-task.ts";
import { isIgnoredWorkspacePath } from "../workspace.ts";
import { compileWorkspaceIgnoreEntries } from "../workspace-ignore-rules.ts";
import { isInternalWorkspaceSeedPath } from "../workspace-seed-paths.ts";
import { shouldSyncWorkspaceFile } from "../workspace-sync.ts";

const WORKER_ROOT = join(import.meta.dir, "..", "..", "..");
const projectIgnore = compileWorkspaceIgnoreEntries([".next", "vendor/", "/tmp/cache"], []).rules;

function syncs(path: string, rules = projectIgnore): boolean {
  return shouldSyncWorkspaceFile({ path, size: 1, mimeType: "application/octet-stream" }, { projectIgnore: rules }).ok;
}

describe("the worker knows no framework: generated output is ordinary until the project lists it", () => {
  test.each([
    ".next/server/app/blog/post.html",
    ".nuxt/dist/client/app.js",
    ".svelte-kit/output/server/index.js",
    "vendor/autoload.php",
    "tmp/cache/assets/sprockets.cache",
    ".DS_Store",
    ".cache/build.bin",
    "node_modules/pkg/index.js",
    "apps/web/node_modules/pkg/index.js",
  ])("%s travels and is kept when the project lists nothing", (path) => {
    expect(isIgnoredWorkspacePath(path)).toBe(false);
    expect(syncs(path, [])).toBe(true);
    expect(isDuplicatablePath("/ws", `/ws/${path}`)).toBe(true);
  });

  test("the project can exclude ordinary dependency and cache trees", () => {
    const rules = compileWorkspaceIgnoreEntries(["node_modules/", ".cache/", ".DS_Store"], []).rules;
    for (const path of [
      "node_modules/pkg/index.js",
      "apps/web/node_modules/pkg/index.js",
      ".cache/build.bin",
      ".DS_Store",
    ]) {
      expect(isIgnoredWorkspacePath(path, rules)).toBe(true);
      expect(syncs(path, rules)).toBe(false);
      expect(isDuplicatablePath("/ws", `/ws/${path}`, rules)).toBe(false);
    }
  });

  test.each([
    ".next/server/app/blog/post.html",
    ".next/cache/webpack/0.pack",
    "apps/web/.next/server/page.html",
    "vendor/autoload.php",
    "packages/api/vendor/bin/phpunit",
    "tmp/cache/assets/sprockets.cache",
  ])("%s never travels, is never kept and is never duplicated once the project lists it", (path) => {
    expect(isIgnoredWorkspacePath(path, projectIgnore)).toBe(true);
    expect(syncs(path)).toBe(false);
    expect(isDuplicatablePath("/ws", `/ws/${path}`, projectIgnore)).toBe(false);
  });

  test.each([
    "out/_next/static/chunks/main.js",
    "out/index.html",
    "tmp/other/file.txt",
    "src/vendor.ts",
    ".private/setting.txt",
    ".well-known/security.txt",
    ".env",
  ])("%s is still the user's content under the same list", (path) => {
    expect(isIgnoredWorkspacePath(path, projectIgnore)).toBe(false);
    expect(syncs(path)).toBe(true);
    expect(isDuplicatablePath("/ws", `/ws/${path}`, projectIgnore)).toBe(true);
  });
});

test("Studio-shaped paths follow project config like every other user file", () => {
  expect(isIgnoredWorkspacePath(".studio/refs/seed.md", projectIgnore)).toBe(false);
  expect(isInternalWorkspaceSeedPath(".studio/refs/seed.md")).toBe(true);
  expect(isIgnoredWorkspacePath(".git/config", projectIgnore)).toBe(false);
});

test("canonical project paths use only project ignore rules for user files", () => {
  const userPaths = [
    ".git/config",
    ".claude/settings.json",
    ".codex/session.json",
    ".session.jsonl",
    "nested/.context/notes.md",
    "nested/.somic-thin-example/file.txt",
  ];
  for (const path of userPaths) {
    expect(isIgnoredWorkspacePath(path, [])).toBe(false);
    expect(syncs(path, [])).toBe(true);
  }
  const rules = compileWorkspaceIgnoreEntries([".git/", ".claude/"], []).rules;
  expect(isIgnoredWorkspacePath(".git/config", rules)).toBe(true);
  expect(syncs(".claude/settings.json", rules)).toBe(false);
  expect(syncs(".codex/session.json", rules)).toBe(true);
  for (const path of [
    ".studio/refs/seed.md",
    ".somic/workspace-apps.json",
    ".somic-provider-state/codex/auth.json",
    ".somic-pull-123",
    ".somic-thin-prompt-123",
  ]) {
    expect(isIgnoredWorkspacePath(path, [])).toBe(false);
    expect(syncs(path, [])).toBe(true);
  }
});

describe("technology knowledge lives in skills and the project's list, not in worker code", () => {
  // The product rule for this concern: no framework names where the worker decides
  // what is copied or kept. A new stack must work by a skill or a config line.
  test.each([
    "src/agent/workspace.ts",
    "src/agent/workspace-ignore-rules.ts",
    "src/agent/workspace-sync.ts",
    "src/agent/duplicate-task.ts",
    "src/agent/dev-server-config.ts",
    "src/sandbox/file-bridge.ts",
    "src/sandbox/workspace-bridge-path-policy.ts",
    "src/sandbox/workspace-pull-archive-script.ts",
    "src/sandbox/workspace-pull-baseline.ts",
  ])("%s names no framework build directory", (relativePath) => {
    const source = readFileSync(join(WORKER_ROOT, relativePath), "utf-8");
    // A directory-shaped name (`.next`, `".next"`, `.next/`), not `iterator.next()`.
    expect(source).not.toMatch(/(^|[\s"'`/(])\.(next|nuxt|svelte-kit|turbo|vercel)(?=[/"'`\s),]|$)/m);
    expect(source).not.toMatch(/__pycache__|\bcomposer\b|\bvendor\//);
  });
});
