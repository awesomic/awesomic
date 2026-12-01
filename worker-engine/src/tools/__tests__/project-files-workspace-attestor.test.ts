import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { access, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attestProjectFileWorkspaceMutation,
  captureProjectWorkspaceFile,
  parseWorkspaceCaptureRefusal,
  WORKSPACE_CAPTURE_ABSENT_EXIT_CODE,
  WORKSPACE_CAPTURE_REFUSED_EXIT_CODES,
} from "../project-files-workspace-attestor.ts";

const ATTESTOR_ENTRY = join(import.meta.dir, "..", "project-files-workspace-attestor.ts");

const bytes = Buffer.from("host-authoritative project file");
const sha256 = createHash("sha256").update(bytes).digest("hex");
let root = "";
let contentPath = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "project-file-host-authority-"));
  await mkdir(join(root, "docs"));
  contentPath = join(root, ".durable-content");
  await writeFile(contentPath, bytes);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function input(operation: "delete" | "restore") {
  return {
    operation,
    workspaceRoot: root,
    workspacePath: "docs/approved.txt",
    sizeBytes: bytes.byteLength,
    sha256,
    contentPath,
  } as const;
}

describe("host-authoritative project-file workspace mutation", () => {
  test("descriptor-captures one exact workspace file for bounded durable projection", async () => {
    const path = join(root, "docs", "approved.txt");
    const capturePath = join(root, ".captured");
    await writeFile(path, bytes);

    const proof = captureProjectWorkspaceFile({
      workspaceRoot: root,
      workspacePath: "docs/approved.txt",
      maxBytes: bytes.byteLength,
      contentPath: capturePath,
    });
    expect(proof).toMatchObject({
      kind: "workspace_captured",
      workspacePath: "docs/approved.txt",
      sizeBytes: bytes.byteLength,
      sha256,
      attestedBy: "host",
    });
    expect(await readFile(capturePath)).toEqual(bytes);
  });

  test("a file that does not exist captures as absent, not as a failure, and writes nothing", async () => {
    const capturePath = join(root, ".captured");
    for (const workspacePath of ["docs/missing.js", "missing-dir/app.js"]) {
      expect(
        captureProjectWorkspaceFile({ workspaceRoot: root, workspacePath, maxBytes: 1024, contentPath: capturePath }),
      ).toBeNull();
    }
    await expect(access(capturePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("the capture process reports a missing file through its own exit status and an unsafe one as a failure", async () => {
    const capturePath = join(root, ".captured");
    await symlink(join(root, ".durable-content"), join(root, "docs", "linked.js"));
    async function capture(workspacePath: string) {
      const encoded = Buffer.from(
        JSON.stringify({
          operation: "capture",
          workspaceRoot: root,
          workspacePath,
          maxBytes: 1024,
          contentPath: capturePath,
        }),
      ).toString("base64url");
      const proc = Bun.spawn(["bun", ATTESTOR_ENTRY, encoded], { stdout: "pipe", stderr: "pipe" });
      const stdout = await new Response(proc.stdout).text();
      return { exitCode: await proc.exited, stdout };
    }

    expect(await capture("docs/missing.js")).toEqual({ exitCode: WORKSPACE_CAPTURE_ABSENT_EXIT_CODE, stdout: "" });
    const unsafe = await capture("docs/linked.js");
    expect(unsafe.exitCode).toBe(WORKSPACE_CAPTURE_REFUSED_EXIT_CODES.unsafe);
    expect(parseWorkspaceCaptureRefusal(unsafe.exitCode, unsafe.stdout)).toEqual({
      reason: "unsafe",
      unsafeKind: "symlink",
    });
    await expect(access(capturePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  // Production 06.11 and 09.11: a site page linked a ~30 MB zip, the capture
  // exited 1 like every other failure, and publish_site answered a bare 500.
  // Each refusal now has its own status and names what to change.
  test("the capture process names an oversized file's size and a hard link apart from a symlink", async () => {
    const capturePath = join(root, ".captured");
    await writeFile(join(root, "docs", "bundle.zip"), Buffer.alloc(2048, 1));
    await writeFile(join(root, "docs", "twin.png"), bytes);
    await link(join(root, "docs", "twin.png"), join(root, "docs", "twin-copy.png"));
    async function capture(workspacePath: string) {
      const encoded = Buffer.from(
        JSON.stringify({
          operation: "capture",
          workspaceRoot: root,
          workspacePath,
          maxBytes: 1024,
          contentPath: capturePath,
        }),
      ).toString("base64url");
      const proc = Bun.spawn(["bun", ATTESTOR_ENTRY, encoded], { stdout: "pipe", stderr: "pipe" });
      const stdout = await new Response(proc.stdout).text();
      return { exitCode: await proc.exited, stdout };
    }

    const oversized = await capture("docs/bundle.zip");
    expect(oversized.exitCode).toBe(WORKSPACE_CAPTURE_REFUSED_EXIT_CODES.oversized);
    expect(parseWorkspaceCaptureRefusal(oversized.exitCode, oversized.stdout)).toEqual({
      reason: "oversized",
      sizeBytes: 2048,
    });
    const hardlink = await capture("docs/twin.png");
    expect(hardlink.exitCode).toBe(WORKSPACE_CAPTURE_REFUSED_EXIT_CODES.unsafe);
    expect(parseWorkspaceCaptureRefusal(hardlink.exitCode, hardlink.stdout)).toEqual({
      reason: "unsafe",
      unsafeKind: "hardlink",
    });
    await expect(access(capturePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("a refusal from an attestor that wrote no detail still yields its reason, and other exits yield none", () => {
    expect(parseWorkspaceCaptureRefusal(WORKSPACE_CAPTURE_REFUSED_EXIT_CODES.oversized, "")).toEqual({
      reason: "oversized",
    });
    expect(
      parseWorkspaceCaptureRefusal(
        WORKSPACE_CAPTURE_REFUSED_EXIT_CODES.unsafe,
        JSON.stringify({ kind: "workspace_capture_refused", reason: "unsafe", unsafeKind: "socket" }),
      ),
    ).toEqual({ reason: "unsafe" });
    expect(parseWorkspaceCaptureRefusal(1, "")).toBeNull();
    expect(parseWorkspaceCaptureRefusal(WORKSPACE_CAPTURE_ABSENT_EXIT_CODE, "")).toBeNull();
  });

  test("descriptor-deletes and restores the exact durable bytes", async () => {
    const path = join(root, "docs", "approved.txt");
    await writeFile(path, bytes);

    const deleted = attestProjectFileWorkspaceMutation(input("delete"));
    expect(deleted).toMatchObject({ kind: "workspace_deleted", afterState: "absent", attestedBy: "host" });
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });

    const restored = attestProjectFileWorkspaceMutation(input("restore"));
    expect(restored).toMatchObject({ kind: "workspace_restored", attestedBy: "host" });
    expect(await readFile(path)).toEqual(bytes);
  });

  test("a delete whose file is already gone from the workspace attests absent and removes nothing", async () => {
    expect(attestProjectFileWorkspaceMutation(input("delete"))).toEqual({
      kind: "workspace_deleted",
      workspacePath: "docs/approved.txt",
      sizeBytes: bytes.byteLength,
      sha256,
      afterState: "absent",
      attestedBy: "host",
    });
    // A compensation delete names the inode it restored, so a missing file is still an error there.
    expect(() =>
      attestProjectFileWorkspaceMutation({ ...input("delete"), expectedIdentity: { dev: "1", ino: "2" } }),
    ).toThrow("unavailable for host deletion");
  });

  test("rejects a symlinked parent without touching its target", async () => {
    const outside = await mkdtemp(join(tmpdir(), "project-file-host-outside-"));
    try {
      await writeFile(join(outside, "approved.txt"), bytes);
      await rm(join(root, "docs"), { recursive: true });
      await symlink(outside, join(root, "docs"));

      expect(() => attestProjectFileWorkspaceMutation(input("delete"))).toThrow();
      expect(await readFile(join(outside, "approved.txt"))).toEqual(bytes);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("rejects a hardlinked leaf without removing either link", async () => {
    const target = join(root, "target.txt");
    const path = join(root, "docs", "approved.txt");
    await writeFile(target, bytes);
    await link(target, path);

    expect(() => attestProjectFileWorkspaceMutation(input("delete"))).toThrow();
    expect(await readFile(target)).toEqual(bytes);
    expect(await readFile(path)).toEqual(bytes);
  });

  test("compensation identity refuses a concurrent replacement", async () => {
    const path = join(root, "docs", "approved.txt");
    const restored = attestProjectFileWorkspaceMutation(input("restore"));
    await rm(path);
    await writeFile(path, bytes);

    expect(() =>
      attestProjectFileWorkspaceMutation({
        ...input("delete"),
        expectedIdentity: restored.afterIdentity,
      }),
    ).toThrow("identity changed");
    expect(await readFile(path)).toEqual(bytes);
  });
});
