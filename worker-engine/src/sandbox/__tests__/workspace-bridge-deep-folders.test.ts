/**
 * Folders at any depth across a real restore → push → agent turn → pull, with
 * the real in-sandbox scanner (bash + GNU find) and the real host bridge.
 *
 * The user-visible promises under test:
 *   - a project with a 68-deep (the production incident) or 200-deep folder
 *     chain restores into a fresh Vercel Sandbox completely, so its chats run;
 *   - the agent's edits and deletions at that depth come home;
 *   - a path too long for any sandbox root is left out of the transfer and
 *     counted, without failing the restore, and the host copy is never deleted.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { access, lstat, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { WORKSPACE_SETTLEMENT_NON_LOSS_SKIP_REASONS } from "../../agent/workspace-settlement-receipt.ts";
import { completeRequiredWorkspaceRestore } from "../../queue/sandbox-turn-policy.ts";
import type { DetachedCommand, SandboxHandle } from "../backend.ts";
import {
  BRIDGE_PATH_TOO_LONG_SKIP_REASON,
  fitsBridgePathLimits,
  LINUX_NAME_MAX_BYTES,
  LINUX_PATH_MAX_BYTES,
  MAX_BRIDGE_PATH_BYTES,
  MAX_BRIDGE_ROOT_PATH_BYTES,
} from "../bridge-limits.ts";
import {
  pullWorkspaceFromSandbox,
  pushWorkspaceToSandbox,
  restorePersistentWorkspaceToSandbox,
} from "../file-bridge.ts";
import { isWorkspacePullDirectorySafe, isWorkspacePullPathSafe } from "../workspace-bridge-path-policy.ts";

const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function roots(): Promise<{ host: string; sandbox: string }> {
  const artifacts = await mkdtemp(join(tmpdir(), "bridge-deep-host-"));
  const sandbox = await mkdtemp(join(tmpdir(), "bridge-deep-sandbox-"));
  cleanup.push(artifacts, sandbox);
  const host = join(artifacts, "projects", "10000000-0000-4000-8000-000000000002");
  await mkdir(host, { recursive: true });
  return { host, sandbox };
}

/** Runs every bridge command for real, like a sandbox would, and keeps the restore marker. */
function localSandbox(): SandboxHandle & { readonly restoreState: () => string | null } {
  let restoreState: "pending" | "complete" = "pending";
  return {
    name: "local",
    workspaceRoot: "/",
    isPersistent: true,
    workspaceRestoreRequired: true,
    get workspaceRestoreState() {
      return restoreState;
    },
    restoreState: () => restoreState,
    async markWorkspaceRestoreComplete() {
      restoreState = "complete";
    },
    async readFile(path) {
      return readFile(path).catch(() => null);
    },
    async writeFile(path, content) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
    },
    async removeFile(path) {
      await unlink(path).catch(() => undefined);
    },
    async exists(path) {
      return access(path).then(
        () => true,
        () => false,
      );
    },
    async mkdir(path) {
      await mkdir(path, { recursive: true });
    },
    async runCommand(cmd, args, opts) {
      const child = Bun.spawn([cmd, ...args], { cwd: opts?.cwd, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { exitCode, stdout, stderr };
    },
    async runCommandDetached(): Promise<DetachedCommand> {
      throw new Error("not used");
    },
    async stop() {},
    async destroy() {},
    async extendTimeout() {},
    getActiveCpuUsageMs() {
      return null;
    },
  } as SandboxHandle & { readonly restoreState: () => string | null };
}

async function put(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

const chain = (depth: number) => Array.from({ length: depth }, (_, index) => `level-${index}`).join("/");

describe("bridge path limits", () => {
  test("admit any folder depth and refuse only what PATH_MAX and NAME_MAX refuse", () => {
    expect(MAX_BRIDGE_PATH_BYTES + MAX_BRIDGE_ROOT_PATH_BYTES + 2).toBe(LINUX_PATH_MAX_BYTES);
    expect(isWorkspacePullPathSafe(`${chain(200)}/deep.txt`)).toBe(true);
    expect(isWorkspacePullDirectorySafe(chain(200), "project")).toBe(true);

    const atLimit = `${"a/".repeat((MAX_BRIDGE_PATH_BYTES - 2) / 2)}bc`;
    expect(Buffer.byteLength(atLimit)).toBe(MAX_BRIDGE_PATH_BYTES);
    expect(fitsBridgePathLimits(atLimit)).toBe(true);
    expect(fitsBridgePathLimits(`${atLimit}c`)).toBe(false);
    expect(isWorkspacePullPathSafe(`${atLimit}c`)).toBe(false);
    // Bytes, not characters: three-byte characters cross the limit at a third the length.
    const cyrillic = "я/".repeat(1200);
    expect(cyrillic.length).toBeLessThan(MAX_BRIDGE_PATH_BYTES);
    expect(fitsBridgePathLimits(cyrillic)).toBe(false);
    expect(fitsBridgePathLimits("x".repeat(LINUX_NAME_MAX_BYTES))).toBe(true);
    expect(fitsBridgePathLimits(`dir/${"x".repeat(LINUX_NAME_MAX_BYTES + 1)}`)).toBe(false);
  });

  test("a bridge root longer than its reserve is refused instead of overflowing PATH_MAX", async () => {
    const { host } = await roots();
    const longRoot = `/${"r".repeat(MAX_BRIDGE_ROOT_PATH_BYTES)}`;
    await expect(pushWorkspaceToSandbox(localSandbox(), host, { sandboxProjectRoot: longRoot })).rejects.toThrow(
      "workspace bridge sandbox roots are invalid",
    );
  });
});

describe.skipIf(process.platform !== "linux")("a project with deep folders over a real turn", () => {
  test.each([68, 200])("a %i-deep folder chain restores, pushes and comes home completely", async (depth) => {
    const { host, sandbox } = await roots();
    const deep = chain(depth);
    await put(host, `${deep}/deep.txt`, "host deep");
    await put(host, `${deep}/gone.txt`, "the agent deletes this");
    await put(host, "top.txt", "host top");

    const sb = localSandbox();
    const restored = await restorePersistentWorkspaceToSandbox(sb, host, { sandboxProjectRoot: sandbox });
    expect(restored.completion).toBe("completed");
    expect(restored.failedPaths).toEqual([]);
    expect(restored.skipped[BRIDGE_PATH_TOO_LONG_SKIP_REASON]).toBeUndefined();
    // The gate that failed every chat of the incident project now lets the turn run.
    expect(await completeRequiredWorkspaceRestore(sb, restored, host)).toBe(true);
    expect(sb.restoreState()).toBe("complete");
    expect(await readFile(join(sandbox, deep, "deep.txt"), "utf8")).toBe("host deep");

    const pushed = await pushWorkspaceToSandbox(sb, host, { sandboxProjectRoot: sandbox });
    expect(pushed.completion).toBe("completed");
    expect(pushed.deletionBaseline?.project.selectionComplete).toBe(true);

    await put(sandbox, `${deep}/deep.txt`, "agent deep");
    await put(sandbox, `${deep}/deeper/new.txt`, "agent new");
    await unlink(join(sandbox, deep, "gone.txt"));
    const pulled = await pullWorkspaceFromSandbox(sb, host, {
      sandboxProjectRoot: sandbox,
      allowHostDeletions: true,
      pushDeletionBaseline: pushed.deletionBaseline,
      pushFailedPaths: pushed.failedPaths,
    });

    expect(pulled.completion).toBe("completed");
    expect(pulled.truncation).toBeUndefined();
    expect(await readFile(join(host, deep, "deep.txt"), "utf8")).toBe("agent deep");
    expect(await readFile(join(host, deep, "deeper/new.txt"), "utf8")).toBe("agent new");
    expect(pulled.deletedPaths).toEqual([`${deep}/gone.txt`]);
    expect(await exists(join(host, deep, "gone.txt"))).toBe(false);
    expect(await readFile(join(host, "top.txt"), "utf8")).toBe("host top");
  }, 60_000);

  test("a path too long for any sandbox root is left out and counted, and the restore still completes", async () => {
    const { host, sandbox } = await roots();
    // 18 folders of 200 bytes: past the bridge's path limit, still a legal host path.
    const longFolder = Array.from({ length: 18 }, (_, index) => `${index}`.padStart(200, "x")).join("/");
    const tooLong = `${longFolder}/kept-on-host.txt`;
    expect(Buffer.byteLength(tooLong)).toBeGreaterThan(MAX_BRIDGE_PATH_BYTES);
    await put(host, tooLong, "host only");
    await put(host, "top.txt", "host top");

    const sb = localSandbox();
    const restored = await restorePersistentWorkspaceToSandbox(sb, host, { sandboxProjectRoot: sandbox });
    expect(restored.completion).toBe("completed");
    expect(restored.failedPaths).toEqual([]);
    expect(restored.skipped[BRIDGE_PATH_TOO_LONG_SKIP_REASON]).toBe(1);
    expect(await completeRequiredWorkspaceRestore(sb, restored, host)).toBe(true);
    expect(await readFile(join(sandbox, "top.txt"), "utf8")).toBe("host top");
    expect(await exists(join(sandbox, tooLong))).toBe(false);
    expect(restored.deletionBaseline?.project.files.map((file) => file.path)).toEqual(["top.txt"]);

    const pushed = await pushWorkspaceToSandbox(sb, host, { sandboxProjectRoot: sandbox });
    expect(pushed.completion).toBe("completed");
    expect(pushed.skipped[BRIDGE_PATH_TOO_LONG_SKIP_REASON]).toBe(1);

    await put(sandbox, "top.txt", "agent top");
    const pulled = await pullWorkspaceFromSandbox(sb, host, {
      sandboxProjectRoot: sandbox,
      allowHostDeletions: true,
      pushDeletionBaseline: pushed.deletionBaseline,
      pushFailedPaths: pushed.failedPaths,
    });

    expect(pulled.completion).toBe("completed");
    expect(pulled.deletedPaths).toEqual([]);
    expect(await readFile(join(host, "top.txt"), "utf8")).toBe("agent top");
    // Absent from the sandbox, yet never treated as an agent deletion.
    expect(await readFile(join(host, tooLong), "utf8")).toBe("host only");
    // The pull's host walk counts the same durable file; settlement must not read it as unsaved work.
    expect(pulled.skipped[BRIDGE_PATH_TOO_LONG_SKIP_REASON]).toBe(1);
    expect(WORKSPACE_SETTLEMENT_NON_LOSS_SKIP_REASONS).toContain(BRIDGE_PATH_TOO_LONG_SKIP_REASON);
  }, 60_000);
});
