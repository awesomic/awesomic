import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspacePath, WorkspacePathError } from "../workspace-path.ts";

let workspaceDir: string;
let outsideDir: string;

beforeEach(async () => {
  workspaceDir = await mkdtemp(join(tmpdir(), "workspace-path-ws-"));
  outsideDir = await mkdtemp(join(tmpdir(), "workspace-path-outside-"));
});

afterEach(async () => {
  await rm(workspaceDir, { recursive: true, force: true });
  await rm(outsideDir, { recursive: true, force: true });
});

describe("resolveWorkspacePath", () => {
  test("resolves relative paths from the server-derived task workspace", async () => {
    await writeFile(join(workspaceDir, "index.html"), "<html></html>");
    expect(
      await resolveWorkspacePath("index.html", {
        SOMIC_TASK_CWD: workspaceDir,
      }),
    ).toBe(join(await realpath(workspaceDir), "index.html"));
  });

  test("rejects traversal, external absolute paths, and symlink escapes", async () => {
    const outsideFile = join(outsideDir, "secret.html");
    await writeFile(outsideFile, "secret");
    await symlink(outsideFile, join(workspaceDir, "escape.html"));
    const env = { SOMIC_TASK_CWD: workspaceDir };
    await expect(resolveWorkspacePath("../secret.html", env)).rejects.toThrow(WorkspacePathError);
    await expect(resolveWorkspacePath(outsideFile, env)).rejects.toThrow(WorkspacePathError);
    await expect(resolveWorkspacePath("escape.html", env)).rejects.toThrow(WorkspacePathError);
  });

  test("requires the server-derived workspace authority", async () => {
    await expect(resolveWorkspacePath("index.html", {})).rejects.toThrow("SOMIC_TASK_CWD is required");
  });

  test("ignores legacy artifact roots outside the server-derived workspace", async () => {
    const legacyFile = join(outsideDir, "legacy.html");
    await writeFile(legacyFile, "<html></html>");

    await expect(
      resolveWorkspacePath(legacyFile, {
        SOMIC_TASK_CWD: workspaceDir,
        ARTIFACTS_DIR: outsideDir,
      }),
    ).rejects.toThrow(WorkspacePathError);
  });
});
