/**
 * The attestor turns a host delete into the `workspace_deleted` proof that lets
 * Studio tombstone a user's project file. Its last guard re-reads the path after
 * the delete call returns; if the file is still there, no proof may be issued.
 *
 * Kept apart from `project-files-workspace-attestor.test.ts`, which CI's Worker
 * suites step skips by name: that file's identity-replacement case relies on a
 * fresh inode number, and the shared runner's filesystem hands the freed inode
 * straight back. This file depends on nothing of the kind, so the step runs it.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ATTESTOR_ENTRY = join(import.meta.dir, "..", "project-files-workspace-attestor.ts");
const UNLINK_NOOP_PRELOAD = fileURLToPath(new URL("./fixtures/attestor-unlink-noop-preload.ts", import.meta.url));

const bytes = Buffer.from("<h1>Launch plan</h1>\n");
const sha256 = createHash("sha256").update(bytes).digest("hex");
let root = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "project-file-post-delete-"));
  await mkdir(join(root, "docs"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("a delete that reports success but leaves the file in place issues no deletion proof", async () => {
  const path = join(root, "docs", "launch-plan.html");
  await writeFile(path, bytes);
  const encoded = Buffer.from(
    JSON.stringify({
      operation: "delete",
      workspaceRoot: root,
      workspacePath: "docs/launch-plan.html",
      sizeBytes: bytes.byteLength,
      sha256,
    }),
  ).toString("base64url");

  const proc = Bun.spawn([process.execPath, "run", "--preload", UNLINK_NOOP_PRELOAD, ATTESTOR_ENTRY, encoded], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  expect({ exitCode: exitCode === 0 ? 0 : "non-zero", stdout }).toEqual({ exitCode: "non-zero", stdout: "" });
  expect(stderr).toContain("workspace deletion did not reach the expected state");
  expect(await readFile(path)).toEqual(bytes);
});
