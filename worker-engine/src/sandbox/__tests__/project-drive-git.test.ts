import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT_DRIVE_LEASE_REASONS, type ProjectDriveCommandInput } from "../project-drive-access.ts";
import { driveHasGitRepository } from "../project-drive-git.ts";
import { createFakeProjectDriveAccess } from "./fake-project-drive-access.ts";

const PROJECT = "11111111-1111-4111-8111-111111111111";
let driveRoot: string;

/** The fake lease runs the probe for real with `sh` in a temporary Drive root. */
function lease(fail = false) {
  const fake = createFakeProjectDriveAccess({ driveRoot });
  fake.state.runAsApp = async (input: ProjectDriveCommandInput) => {
    if (fail) throw new Error("vm gone");
    const proc = Bun.spawn([input.cmd, ...input.args], { cwd: driveRoot, env: input.env, stdout: "pipe" });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return { exitCode, stdout, stderr: "" };
  };
  return fake.access.open({ projectId: PROJECT, reason: PROJECT_DRIVE_LEASE_REASONS.MirrorRefresh });
}

beforeEach(() => {
  driveRoot = mkdtempSync(join(tmpdir(), "drive-git-"));
});
afterEach(() => rmSync(driveRoot, { recursive: true, force: true }));

describe("driveHasGitRepository", () => {
  test("reads .git on the Drive itself", async () => {
    expect(await driveHasGitRepository(await lease())).toBe(false);
    mkdirSync(join(driveRoot, ".git"));
    expect(await driveHasGitRepository(await lease())).toBe(true);
  });

  test("an unreachable Drive drops the hint instead of failing the turn", async () => {
    mkdirSync(join(driveRoot, ".git"));
    expect(await driveHasGitRepository(await lease(true))).toBe(false);
  });
});
