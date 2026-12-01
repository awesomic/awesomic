/**
 * Real-volume proof for the deletion fix.
 *
 * Every other deletion test narrows the transfer limits so a tiny fixture
 * crosses them. This one keeps the SHIPPED 1 GiB page limit and builds a
 * project bigger than it on a real filesystem, so the page boundary is the
 * product's own — the exact condition a multi-gigabyte user project hits.
 *
 * It writes ~1.2 GB to the temp disk and removes it again: ~12 s on a dev
 * machine, ~90 s on the CI runner. It has no environment gate, because this
 * file is the only evidence that the narrowed-limit tests describe the shipped
 * boundary and a test that skips proves nothing. In CI it runs once per run, in
 * the settlement-bridge suite (`*bridge*` family in
 * `scripts/ci-test-suites.ts`); the Worker suites step and `bun run preflight`
 * list it in `excluded_files` so it does not run a second time.
 */
import { describe, expect, test } from "bun:test";
import { access, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { SandboxHandle } from "../backend.ts";
import { MAX_BRIDGE_TOTAL_BYTES } from "../bridge-limits.ts";
import { pullWorkspaceFromSandbox, restorePersistentWorkspaceToSandbox } from "../file-bridge.ts";

function localSandbox(): SandboxHandle {
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` };
  return {
    name: "local",
    workspaceRoot: "/",
    isPersistent: false,
    async readFile(path: string) {
      try {
        return await readFile(path);
      } catch {
        return null;
      }
    },
    async writeFile(path: string, content: Buffer) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
    },
    async removeFile(path: string) {
      await unlink(path).catch(() => undefined);
    },
    async exists(path: string) {
      return access(path).then(
        () => true,
        () => false,
      );
    },
    async mkdir(path: string) {
      await mkdir(path, { recursive: true });
    },
    async runCommand(cmd: string, args: string[], opts?: { cwd?: string }) {
      const child = Bun.spawn([cmd, ...args], {
        cwd: opts?.cwd,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { exitCode, stdout, stderr };
    },
    async runCommandDetached(): Promise<never> {
      throw new Error("not used");
    },
    async stop() {},
    async destroy() {},
    async extendTimeout() {},
    getActiveCpuUsageMs() {
      return null;
    },
  } as unknown as SandboxHandle;
}

describe("real volume beyond the shipped content page", () => {
  test("deletes files past the 1 GiB page, names a sibling-edited one, and keeps a sibling's new file", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "bridge-real-volume-"));
    const ws = join(artifactsRoot, "projects", "10000000-0000-4000-8000-000000000001");
    const sandbox = await mkdtemp(join(tmpdir(), "bridge-real-volume-sandbox-"));
    await mkdir(join(ws, ".awesomic"), { recursive: true });
    const sb = localSandbox();

    try {
      // Fill the shipped page with bulk media, exactly like a real project's
      // renders, so the hidden files below land on a later page.
      const bulk = Buffer.alloc(64 * 1024 * 1024, 7);
      const pageFillChunks = Math.ceil(MAX_BRIDGE_TOTAL_BYTES / bulk.byteLength) + 2;
      for (let i = 0; i < pageFillChunks; i++) {
        await writeFile(join(ws, `media-${String(i).padStart(3, "0")}.bin`), bulk);
      }
      await writeFile(join(ws, ".awesomic/unique.txt"), "one of a kind, no copy anywhere");
      await writeFile(join(ws, ".awesomic/edited.txt"), "before");

      const restored = await restorePersistentWorkspaceToSandbox(sb, ws, { sandboxProjectRoot: sandbox });
      expect(restored.completion).toBe("completed");
      // Prove the shipped 1 GiB page really overflowed: without this the test
      // would pass on unfixed code too and prove nothing.
      expect(restored.skipped.total_cap ?? 0).toBeGreaterThan(0);
      const baselinePaths = restored.deletionBaseline?.project.files.map((f) => f.path) ?? [];
      expect(baselinePaths).toContain(".awesomic/unique.txt");

      // The agent deletes both hidden files inside the sandbox.
      await unlink(join(sandbox, ".awesomic/unique.txt"));
      await unlink(join(sandbox, ".awesomic/edited.txt"));
      // Meanwhile another chat writes on the host.
      await writeFile(join(ws, ".awesomic/created.txt"), "another chat's new file");
      await writeFile(join(ws, ".awesomic/edited.txt"), "edited");

      const pulled = await pullWorkspaceFromSandbox(sb, ws, {
        sandboxProjectRoot: sandbox,
        pushDeletionBaseline: restored.deletionBaseline,
        pushFailedPaths: restored.failedPaths,
      });

      // The later save wins, as in the narrowed-limit tests in file-bridge.test.ts:
      // the file another chat edited after the push is still deleted and named in
      // `overwrittenDeletedPaths` (its tombstone keeps it restorable), while a file
      // the other chat CREATED is untouched.
      expect([...pulled.deletedPaths].sort()).toEqual([".awesomic/edited.txt", ".awesomic/unique.txt"]);
      expect(pulled.overwrittenDeletedPaths).toEqual([".awesomic/edited.txt"]);
      await expect(readFile(join(ws, ".awesomic/unique.txt"))).rejects.toThrow();
      await expect(readFile(join(ws, ".awesomic/edited.txt"))).rejects.toThrow();
      expect(await readFile(join(ws, ".awesomic/created.txt"), "utf8")).toBe("another chat's new file");
      expect(pulled.skipped.delete_failed ?? 0).toBe(0);
    } finally {
      await rm(resolve(ws, "..", ".."), { recursive: true, force: true });
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 600_000);
});
