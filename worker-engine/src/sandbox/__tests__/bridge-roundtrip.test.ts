import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DetachedCommand, SandboxHandle } from "../backend.ts";
import { MAX_BRIDGE_FILE_BYTES, MAX_BRIDGE_FILES, MAX_BRIDGE_TOTAL_BYTES } from "../bridge-limits.ts";
import {
  isWorkspacePullPathAllowed,
  pullWorkspaceFromSandbox,
  pushWorkspaceToSandbox,
  type WorkspaceBridgeRootKind,
} from "../file-bridge.ts";
import { projectVmName } from "../project-vm-name.ts";

const workspaces: string[] = [];

afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((workspace) => rm(workspace, { force: true, recursive: true })));
});

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "bridge-roundtrip-"));
  workspaces.push(root);
  return root;
}

interface FakeSandbox extends SandboxHandle {
  readonly files: Map<string, Buffer>;
  failWrites: ReadonlySet<string>;
  forceSelectionTruncation: boolean;
  forceManifestTruncation: boolean;
}

function fakeSandbox(): FakeSandbox {
  const files = new Map<string, Buffer>();
  const handle: FakeSandbox = {
    name: "bridge-roundtrip-fake",
    workspaceRoot: "/sandbox",
    isPersistent: false,
    files,
    failWrites: new Set(),
    forceSelectionTruncation: false,
    forceManifestTruncation: false,
    async readFile(path) {
      return files.get(path) ?? null;
    },
    async writeFile(path, content) {
      if (handle.failWrites.has(path)) throw new Error(`injected write failure: ${path}`);
      files.set(path, Buffer.from(content));
    },
    async removeFile(path) {
      files.delete(path);
    },
    async exists(path) {
      return files.has(path);
    },
    async mkdir() {},
    async runCommand(command, args, options) {
      const root = options?.cwd;
      if (!root) return { exitCode: 1, stdout: "", stderr: "missing cwd" };

      if (command === "sh") {
        for (const statement of (args[1] ?? "").split(/[;\n]/)) {
          const move = statement.trim().match(/^mv\s+(\S+)\s+(\S+)$/);
          if (move) {
            const source = join(root, move[1] as string);
            const content = files.get(source);
            if (!content) return { exitCode: 1, stdout: "", stderr: `missing source: ${move[1]}` };
            files.delete(source);
            files.set(join(root, move[2] as string), content);
            continue;
          }
          const removal = statement.trim().match(/^rm(?:\s+-f)?\s+(\S+)$/);
          if (removal) files.delete(join(root, removal[1] as string));
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }

      if (command !== "bash") return { exitCode: 1, stdout: "", stderr: `unexpected command: ${command}` };
      const archivePath = args[5];
      const manifestPath = args[7];
      const rootKind = (args[8] ?? "project") as WorkspaceBridgeRootKind;
      const maxFiles = Number(args[9] ?? MAX_BRIDGE_FILES);
      const maxBytes = Number(args[10] ?? MAX_BRIDGE_TOTAL_BYTES);
      const paginationPath = args[15] ?? "";
      const paginationIdentity = args[16] ?? "";
      const paginationOffset = Number(args[17] ?? 0);
      const paginationIndex = Number(args[19] ?? 0);
      const paginationMode = args[20] ?? "none";
      if (!archivePath || !manifestPath) return { exitCode: 1, stdout: "", stderr: "missing pull path" };

      const prefix = `${root}/`;
      const candidates = [...files.entries()]
        .filter(([path]) => path.startsWith(prefix))
        .map(([path, content]) => ({ path: path.slice(prefix.length), content }))
        .filter((file) => isWorkspacePullPathAllowed(file.path, rootKind))
        .sort((left, right) => left.path.localeCompare(right.path));
      let plannedCandidates = candidates.filter((file) => file.content.byteLength <= MAX_BRIDGE_FILE_BYTES);
      if (paginationPath) {
        const planKey = paginationPath;
        const storedPlan = files.get(planKey);
        if (paginationMode === "create") {
          if (storedPlan) return { exitCode: 1, stdout: "", stderr: "pagination plan already exists" };
          files.set(planKey, Buffer.from(JSON.stringify(plannedCandidates.map((file) => file.path))));
        } else if (paginationMode === "resume") {
          if (!storedPlan) return { exitCode: 1, stdout: "", stderr: "missing pagination plan" };
          const byPath = new Map(candidates.map((file) => [file.path, file]));
          plannedCandidates = (JSON.parse(storedPlan.toString()) as string[])
            .map((path) => byPath.get(path))
            .filter((file) => file !== undefined);
        } else return { exitCode: 1, stdout: "", stderr: "invalid pagination mode" };
      }
      const archiveInput: Record<string, Buffer> = Object.create(null);
      let selectedCount = 0;
      let selectedBytes = 0;
      let oversized = paginationPath ? candidates.length - plannedCandidates.length : 0;
      let fileCountCap = 0;
      let totalCap = 0;
      const selectionCandidates = paginationPath ? plannedCandidates.slice(paginationIndex) : candidates;
      for (const file of selectionCandidates) {
        if (file.content.byteLength > MAX_BRIDGE_FILE_BYTES) oversized++;
        else if (selectedCount >= maxFiles) {
          fileCountCap = selectionCandidates.length - selectedCount;
          break;
        } else if (selectedBytes + file.content.byteLength > maxBytes) {
          totalCap = selectionCandidates.length - selectedCount;
          break;
        } else {
          archiveInput[file.path] = file.content;
          selectedCount++;
          selectedBytes += file.content.byteLength;
        }
      }
      if (handle.forceSelectionTruncation) fileCountCap++;
      const archive = Buffer.from(await new Bun.Archive(archiveInput).bytes());
      const manifestCandidates = handle.forceManifestTruncation ? candidates.slice(0, -1) : candidates;
      const manifest = Buffer.concat(
        manifestCandidates.map((file) =>
          Buffer.from(
            `${file.path}\0${file.content.byteLength}\0${createHash("sha256").update(file.content).digest("hex")}\0`,
          ),
        ),
      );
      files.set(archivePath, archive);
      files.set(manifestPath, manifest);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          version: 4,
          archivePath,
          archiveBytes: archive.byteLength,
          manifestPath,
          manifestBytes: manifest.byteLength,
          manifestCount: manifestCandidates.length,
          manifestComplete: !handle.forceManifestTruncation,
          manifestEntryCap: handle.forceManifestTruncation ? 1 : 0,
          manifestBytesCap: 0,
          selectedCount,
          selectedBytes,
          directoryCount: 0,
          directoryCap: 0,
          selectionComplete: oversized + fileCountCap + totalCap === 0,
          oversized,
          fileCountCap,
          totalCap,
          baselineIdentity: null,
          hashAlgorithm: "sha256sum",
          manifestDigestComplete: true,
          paginationIdentity: paginationPath ? paginationIdentity : null,
          paginationOffset: paginationPath ? paginationOffset : 0,
          paginationNextOffset: paginationPath ? paginationIndex + selectedCount : 0,
          paginationCount: paginationPath ? plannedCandidates.length : 0,
          paginationIndex: paginationPath ? paginationIndex + selectedCount : 0,
        }),
        stderr: "",
      };
    },
    async runCommandDetached(): Promise<DetachedCommand> {
      throw new Error("not used by the bridge");
    },
    async stop() {},
    async destroy() {},
    async extendTimeout() {},
    getActiveCpuUsageMs() {
      return null;
    },
  };
  return handle;
}

async function pushMutatePull(
  sandbox: FakeSandbox,
  host: string,
  mutation: string,
  options: { allowHostDeletions?: boolean } = {},
) {
  const pushed = await pushWorkspaceToSandbox(sandbox, host);
  const mutated = await sandbox.runCommand("sh", ["-c", mutation], { cwd: host });
  expect(mutated).toMatchObject({ exitCode: 0 });
  const pulled = await pullWorkspaceFromSandbox(sandbox, host, {
    allowHostDeletions: options.allowHostDeletions ?? true,
    pushFailedPaths: pushed.failedPaths,
    pushDeletionBaseline: pushed.deletionBaseline,
  });
  return { pushed, pulled };
}

describe("project VM: the Drive is the project root", () => {
  const PROJECT_ID = "123e4567-e89b-42d3-a456-426614174000";

  test("neither the push nor the pull moves a project file between the host copy and the Drive", async () => {
    const host = await workspace();
    await writeFile(join(host, "stale.html"), "host cache only");
    await mkdir(join(host, "old"), { recursive: true });
    await writeFile(join(host, "old/page.html"), "host cache only");
    const sandbox = fakeSandbox();
    (sandbox as { name: string }).name = projectVmName(PROJECT_ID);
    // A teammate already changed the Drive: the host copy is older.
    sandbox.files.set(join(host, "index.html"), Buffer.from("drive bytes"));

    const pushed = await pushWorkspaceToSandbox(sandbox, host);
    expect(pushed.completion).toBe("completed");
    expect(pushed.count).toBe(0);
    expect([...sandbox.files.keys()]).toEqual([join(host, "index.html")]);
    // The host copy is never walked: an empty, incomplete project baseline authorizes no deletion.
    expect(pushed.deletionBaseline?.project).toEqual({ files: [], directories: [], selectionComplete: false });

    const pulled = await pullWorkspaceFromSandbox(sandbox, host, {
      allowHostDeletions: true,
      pushFailedPaths: pushed.failedPaths,
      pushDeletionBaseline: pushed.deletionBaseline,
    });
    // Files mirrors the Drive directly; the host copy is never refreshed from it.
    expect(pulled.completion).toBe("completed");
    expect(pulled.changedPaths).toEqual([]);
    expect(pulled.deletedPaths).toEqual([]);
    await expect(access(join(host, "index.html"))).rejects.toThrow();
    expect(await readFile(join(host, "stale.html"), "utf8")).toBe("host cache only");
  });

  test("a turn start on a big project never reads the host copy, so the event loop keeps running", async () => {
    const host = await workspace();
    // 5,000 files took ~1.5 s of synchronous read+hash before; prod's 47,781 froze the worker for 30 s.
    for (let directory = 0; directory < 50; directory++) {
      await mkdir(join(host, `dir-${directory}`), { recursive: true });
      await Promise.all(
        Array.from({ length: 100 }, (_, file) =>
          writeFile(join(host, `dir-${directory}/file-${file}.txt`), "x".repeat(2048)),
        ),
      );
    }
    const sandbox = fakeSandbox();
    (sandbox as { name: string }).name = projectVmName(PROJECT_ID);

    let maxLagMs = 0;
    let last = performance.now();
    const probe = setInterval(() => {
      const now = performance.now();
      maxLagMs = Math.max(maxLagMs, now - last - 5);
      last = now;
    }, 5);
    try {
      const pushed = await pushWorkspaceToSandbox(sandbox, host);
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(pushed.completion).toBe("completed");
      expect(pushed.count).toBe(0);
      expect(pushed.failedPaths).toEqual([]);
    } finally {
      clearInterval(probe);
    }
    expect(maxLagMs).toBeLessThan(200);
    expect(sandbox.files.size).toBe(0);
  });
});

describe("sandbox bridge round-trip matrix", () => {
  test("round-trips a shell move and prunes the emptied ancestor chain", async () => {
    const host = await workspace();
    await mkdir(join(host, "images/ads/gojiberry-ai"), { recursive: true });
    await writeFile(join(host, "images/ads/gojiberry-ai/ad-1.png"), "pixel");
    const sandbox = fakeSandbox();

    const { pulled } = await pushMutatePull(sandbox, host, "mv images/ads/gojiberry-ai/ad-1.png images/ad-1.png");

    expect(await readFile(join(host, "images/ad-1.png"), "utf8")).toBe("pixel");
    await expect(access(join(host, "images/ads"))).rejects.toThrow();
    expect(pulled.deletedPaths).toEqual(["images/ads/gojiberry-ai/ad-1.png"]);
  });

  test("removes every now-empty directory after a chained shell deletion", async () => {
    const host = await workspace();
    await mkdir(join(host, "generated/a/b"), { recursive: true });
    await writeFile(join(host, "generated/a/b/output.txt"), "temporary");
    await writeFile(join(host, "keep.txt"), "durable");

    const { pulled } = await pushMutatePull(fakeSandbox(), host, "rm generated/a/b/output.txt");

    await expect(access(join(host, "generated"))).rejects.toThrow();
    expect(await readFile(join(host, "keep.txt"), "utf8")).toBe("durable");
    expect(pulled.deletedPaths).toEqual(["generated/a/b/output.txt"]);
  });

  test("suppresses host deletion when the push of an absent file failed", async () => {
    const host = await workspace();
    const lost = join(host, "lost.txt");
    await writeFile(lost, "must survive");
    const sandbox = fakeSandbox();
    sandbox.failWrites = new Set([lost]);

    const pushed = await pushWorkspaceToSandbox(sandbox, host);
    const pulled = await pullWorkspaceFromSandbox(sandbox, host, {
      allowHostDeletions: true,
      pushFailedPaths: pushed.failedPaths,
      pushDeletionBaseline: pushed.deletionBaseline,
    });

    expect(pushed.failedPaths).toEqual([{ root: "project", path: "lost.txt", reason: "transfer_failed" }]);
    expect(await readFile(lost, "utf8")).toBe("must survive");
    expect(pulled.deletedPaths).toEqual([]);
  });

  test("allows deletion from a complete manifest when content selection is truncated", async () => {
    const host = await workspace();
    await writeFile(join(host, "host-only.txt"), "must survive");
    const sandbox = fakeSandbox();
    sandbox.forceSelectionTruncation = true;

    const { pulled } = await pushMutatePull(sandbox, host, "rm host-only.txt");

    await expect(access(join(host, "host-only.txt"))).rejects.toThrow();
    expect(pulled.completion).toBe("incomplete");
    expect(pulled.skipped.delete_unsafe_truncated).toBeUndefined();
    expect(pulled.deletedPaths).toEqual(["host-only.txt"]);
  });

  test("refuses deletion when the separately transferred manifest is incomplete", async () => {
    const host = await workspace();
    await writeFile(join(host, "host-only.txt"), "must survive");
    const sandbox = fakeSandbox();
    sandbox.forceManifestTruncation = true;

    const { pulled } = await pushMutatePull(sandbox, host, "rm host-only.txt");

    expect(await readFile(join(host, "host-only.txt"), "utf8")).toBe("must survive");
    expect(pulled.completion).toBe("incomplete");
    expect(pulled.skipped.delete_unsafe_truncated).toBe(1);
    expect(pulled.deletedPaths).toEqual([]);
  });

  test("deletes the sole baseline file when the complete archive confirms it absent", async () => {
    const host = await workspace();
    await writeFile(join(host, "host-only.txt"), "delete me");

    const { pulled } = await pushMutatePull(fakeSandbox(), host, "rm host-only.txt");

    await expect(access(join(host, "host-only.txt"))).rejects.toThrow();
    expect(pulled.skipped.delete_empty_enumeration_confirmed).toBe(1);
    expect(pulled.skipped.delete_unsafe_empty_enumeration).toBeUndefined();
    expect(pulled.deletedPaths).toEqual(["host-only.txt"]);
  });
});

/**
 * #2200: settlement recovery reads `sandboxProjectFiles` to tell a runtime that
 * lost the turn's work from one whose work already reached the host. Both pulls
 * here use recovery's options: no host deletions, no push baseline.
 */
describe("what a recovery pull reports the runtime holds", () => {
  const RECOVERY_OPTIONS = { allowHostDeletions: false, pushFailedPaths: [] } as const;

  test("a runtime with an empty project tree reports zero files from a complete manifest", async () => {
    const host = await workspace();
    await writeFile(join(host, "kept.txt"), "already on the host");

    const pulled = await pullWorkspaceFromSandbox(fakeSandbox(), host, RECOVERY_OPTIONS);

    expect(pulled.sandboxProjectFiles).toBe(0);
    expect(pulled.truncation).toBeUndefined();
    expect(pulled.changedPaths).toEqual([]);
    expect(await readFile(join(host, "kept.txt"), "utf8")).toBe("already on the host");
  });

  test("a runtime whose files already reached the host reports them although nothing changes", async () => {
    const host = await workspace();
    await writeFile(join(host, "index.html"), "<h1>before</h1>");
    const sandbox = fakeSandbox();
    await pushWorkspaceToSandbox(sandbox, host);
    // This fake mirrors the host tree path as its project root.
    await sandbox.writeFile(join(host, "hello.txt"), Buffer.from("turn output"));
    // The live pull copied the turn's file, then the worker died before recording it.
    expect((await pullWorkspaceFromSandbox(sandbox, host, RECOVERY_OPTIONS)).changedPaths).toEqual(["hello.txt"]);
    expect(await readFile(join(host, "hello.txt"), "utf8")).toBe("turn output");

    const recovered = await pullWorkspaceFromSandbox(sandbox, host, RECOVERY_OPTIONS);

    expect(recovered.changedPaths).toEqual([]);
    expect(recovered.sandboxProjectFiles).toBe(2);
  });

  test("an incomplete runtime manifest reports no count rather than an empty tree", async () => {
    const host = await workspace();
    const sandbox = fakeSandbox();
    sandbox.forceManifestTruncation = true;

    const pulled = await pullWorkspaceFromSandbox(sandbox, host, RECOVERY_OPTIONS);

    expect(pulled).not.toHaveProperty("sandboxProjectFiles");
  });
});
