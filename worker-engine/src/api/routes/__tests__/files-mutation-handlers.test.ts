import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { type FileHandle, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHAT_ATTACHMENT_UPLOAD_PURPOSE } from "@/agent/chat-attachment-contract.ts";
import { resolveProjectWorkspacePath, resolveTaskWorkspacePath } from "@/agent/workspace.ts";
import { WORKSPACE_DELETE_AUTHORITY } from "@/agent/workspace-deletion-contract.ts";
import { DEFAULT_WORKSPACE_FILE_MAX_BYTES } from "@/agent/workspace-file-limits.ts";
import type { ProjectAccessContext } from "@/api/middleware/project-access.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import type { HeadResult, PutOptions, PutResult, Range, StorageDriver } from "@/storage/driver.ts";
import {
  createFileMutationHandlers,
  WORKSPACE_LIFECYCLE_PARTIAL_STATE_ERROR_CODE,
} from "../files-mutation-handlers.ts";

const projectId = "11111111-1111-4111-8111-111111111111";
const fileId = "22222222-2222-4222-8222-222222222222";
const sourceTaskId = "44444444-4444-4444-8444-444444444444";
const sourceSessionId = "55555555-5555-4555-8555-555555555555";
const restoreDeletedAt = "2026-07-28T12:00:00.000Z";

function restoreRequest(expectedDeletedAt = restoreDeletedAt): Request {
  return new Request(`http://x/files/${fileId}/restore`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ expected_deleted_at: expectedDeletedAt }),
  });
}

const ctx: ProjectAccessContext = {
  projectId,
  userId: "33333333-3333-4333-8333-333333333333",
  projectRole: "owner",
  externalTalent: null,
} as ProjectAccessContext;

describe("createFileMutationHandlers deleteFile", () => {
  const cleanupRoots: string[] = [];

  afterEach(async () => {
    await Promise.all(cleanupRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  /**
   * A chat attachment is the one Files row that reaches a shared-mode project
   * without a sync origin: the projection stamps it `chat_attachment`, which is
   * deliberately not a WORKSPACE_SYNC_SOURCE_KIND, and gives it no task_id. Its
   * bytes are still in the canonical project tree, so a delete that does not
   * mirror them leaves the Files page showing the file gone while the agent
   * still reads it from its workspace.
   */
  test("a deleted chat attachment leaves the canonical workspace on disk", async () => {
    const roots = await workspaceRoots();
    const attachment = join(roots.projectRoot, "brief.pdf");
    await writeFile(attachment, "attachment bytes", "utf8");
    const pool = new DeletePool({
      name: "brief.pdf",
      parentFolderId: null,
      sourceKind: CHAT_ATTACHMENT_UPLOAD_PURPOSE,
      sourcePath: "brief.pdf",
      purpose: CHAT_ATTACHMENT_UPLOAD_PURPOSE,
      sessionCwdPath: roots.projectRoot,
      workspaceModelEnabled: true,
    });
    const handlers = handlersFor(pool, roots.artifactsRoot);

    const response = await handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx);

    expect(response.status).toBe(204);
    expect(pool.deleteAuthority).toBe(WORKSPACE_DELETE_AUTHORITY.user);
    await expect(readFile(attachment, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("an attachment path that is not a plain project-root leaf is never unlinked", async () => {
    const roots = await workspaceRoots();
    const nested = join(roots.projectRoot, "pages", "about.html");
    await writeFile(nested, "about", "utf8");
    const pool = new DeletePool({
      name: "about.html",
      parentFolderId: null,
      sourceKind: CHAT_ATTACHMENT_UPLOAD_PURPOSE,
      sourcePath: "pages/about.html",
      purpose: CHAT_ATTACHMENT_UPLOAD_PURPOSE,
      sessionCwdPath: roots.projectRoot,
      workspaceModelEnabled: true,
    });
    const handlers = handlersFor(pool, roots.artifactsRoot);

    const response = await handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx);

    expect(response.status).toBe(204);
    // The row is tombstoned, but nothing outside the attachment shape is touched.
    expect(await readFile(nested, "utf8")).toBe("about");
  });

  test("a non-attachment row keeps taking the sync-origin path", async () => {
    const roots = await workspaceRoots();
    const agentWritten = join(roots.projectRoot, "pages", "about.html");
    await writeFile(agentWritten, "about", "utf8");
    const pool = new DeletePool({
      name: "about.html",
      parentFolderId: "folder-pages",
      sourcePath: "pages/about.html",
      sessionCwdPath: roots.projectRoot,
      workspaceModelEnabled: true,
    });
    const handlers = handlersFor(pool, roots.artifactsRoot);

    const response = await handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx);

    expect(response.status).toBe(204);
    await expect(readFile(agentWritten, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("session provenance keeps the claimed project root after the rollout flag flips off", async () => {
    const roots = await workspaceRoots();
    await writeFile(join(roots.projectRoot, "pages", "about.html"), "about", "utf8");
    const pool = new DeletePool({
      name: "about.html",
      parentFolderId: "folder-pages",
      sourcePath: "pages/about.html",
      sessionCwdPath: roots.projectRoot,
      workspaceModelEnabled: false,
    });
    const handlers = handlersFor(pool, roots.artifactsRoot);

    const response = await handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx);

    expect(response.status).toBe(204);
    expect(pool.deleted).toBe(true);
    expect(pool.deleteAuthority).toBe(WORKSPACE_DELETE_AUTHORITY.user);
    expect(pool.workspaceModeLookupCount).toBe(0);
    await expect(readFile(join(roots.projectRoot, "pages", "about.html"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  test("session provenance keeps the claimed task root after the rollout flag flips on", async () => {
    const roots = await workspaceRoots();
    await writeFile(join(roots.taskRoot, "index.html"), "legacy", "utf8");
    const pool = new DeletePool({
      name: "index.html",
      parentFolderId: null,
      sourcePath: "index.html",
      sessionCwdPath: roots.taskRoot,
      workspaceModelEnabled: true,
    });
    const handlers = handlersFor(pool, roots.artifactsRoot);

    const response = await handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx);

    expect(response.status).toBe(204);
    expect(pool.workspaceModeLookupCount).toBe(0);
    await expect(readFile(join(roots.taskRoot, "index.html"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  /**
   * Migration 196 fences writes to a shared-mode project's files at the
   * database, admitting them only under a transaction-local marker. The delete
   * has to take that marker inside its own transaction or the trigger refuses
   * what the route already allowed — and it must not take it on a project that
   * is not in shared mode, where the fence is not in play at all.
   */
  test("takes the database fence's admission marker when the project is in shared workspace mode", async () => {
    const roots = await workspaceRoots();
    await writeFile(join(roots.taskRoot, "index.html"), "shared", "utf8");
    const pool = new DeletePool({
      name: "index.html",
      parentFolderId: null,
      sourcePath: "index.html",
      sessionCwdPath: roots.taskRoot,
      workspaceModelEnabled: true,
    });
    const handlers = handlersFor(pool, roots.artifactsRoot);

    const response = await handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx);

    expect(response.status).toBe(204);
    expect(pool.projectionMarkerTaken).toBe(1);
    expect(pool.deleteAuthority).toBe(WORKSPACE_DELETE_AUTHORITY.user);
  });

  test("never takes the admission marker on a project outside shared workspace mode", async () => {
    const roots = await workspaceRoots();
    await writeFile(join(roots.projectRoot, "pages", "about.html"), "about", "utf8");
    const pool = new DeletePool({
      name: "about.html",
      parentFolderId: "folder-pages",
      sourcePath: "pages/about.html",
      sessionCwdPath: roots.projectRoot,
      workspaceModelEnabled: false,
    });
    const handlers = handlersFor(pool, roots.artifactsRoot);

    const response = await handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx);

    expect(response.status).toBe(204);
    expect(pool.projectionMarkerTaken).toBe(0);
  });

  test("legacy sync metadata without a session falls back to the current rollout mode", async () => {
    const roots = await workspaceRoots();
    await writeFile(join(roots.taskRoot, "index.html"), "legacy", "utf8");
    const pool = new DeletePool({
      name: "index.html",
      parentFolderId: null,
      sourcePath: "index.html",
      sessionId: null,
      workspaceModelEnabled: false,
    });
    const handlers = handlersFor(pool, roots.artifactsRoot);

    const response = await handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx);

    expect(response.status).toBe(204);
    expect(pool.workspaceModeLookupCount).toBe(1);
    await expect(readFile(join(roots.taskRoot, "index.html"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("unsafe producer metadata never reaches filesystem unlink", async () => {
    const roots = await workspaceRoots();
    const outside = join(roots.artifactsRoot, "outside.txt");
    await writeFile(outside, "keep", "utf8");
    const pool = new DeletePool({
      name: "outside.txt",
      parentFolderId: null,
      sourcePath: "../outside.txt",
      workspaceModelEnabled: true,
    });
    const handlers = handlersFor(pool, roots.artifactsRoot);

    const response = await handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx);

    expect(response.status).toBe(204);
    expect(pool.deleted).toBe(true);
    expect(await readFile(outside, "utf8")).toBe("keep");
  });

  test("fails closed on a symlinked parent without touching its target or durable row", async () => {
    const roots = await workspaceRoots();
    const outside = await mkdtemp(join(tmpdir(), "files-mutation-outside-"));
    cleanupRoots.push(outside);
    await writeFile(join(outside, "about.html"), "keep", "utf8");
    await rm(join(roots.projectRoot, "pages"), { recursive: true });
    await symlink(outside, join(roots.projectRoot, "pages"));
    const pool = new DeletePool({
      name: "about.html",
      parentFolderId: null,
      sourcePath: "pages/about.html",
      sessionCwdPath: roots.projectRoot,
      workspaceModelEnabled: true,
    });
    const handlers = handlersFor(pool, roots.artifactsRoot);

    await expect(handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx)).rejects.toThrow();

    expect(pool.deleted).toBe(false);
    expect(await readFile(join(outside, "about.html"), "utf8")).toBe("keep");
  });

  test("unlinks a planted leaf symlink as an entry without touching its target", async () => {
    const roots = await workspaceRoots();
    const outside = await mkdtemp(join(tmpdir(), "files-mutation-outside-"));
    cleanupRoots.push(outside);
    await writeFile(join(outside, "about.html"), "keep", "utf8");
    await symlink(join(outside, "about.html"), join(roots.projectRoot, "about.html"));
    const pool = new DeletePool({
      name: "about.html",
      parentFolderId: null,
      sourcePath: "about.html",
      sessionCwdPath: roots.projectRoot,
      workspaceModelEnabled: true,
    });
    const handlers = handlersFor(pool, roots.artifactsRoot);

    const response = await handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx);

    expect(response.status).toBe(204);
    expect(pool.deleted).toBe(true);
    expect(await readFile(join(outside, "about.html"), "utf8")).toBe("keep");
  });

  test("preserves idempotent success when the durable row is already absent", async () => {
    const roots = await workspaceRoots();
    const pool = new DeletePool({ name: "missing.html", parentFolderId: null, live: false });
    const handlers = handlersFor(pool, roots.artifactsRoot);

    const response = await handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx);

    expect(response.status).toBe(204);
    expect(pool.deleted).toBe(false);
  });

  test("upgrades a workspace-scan tombstone to user authority without recording a second deletion", async () => {
    const roots = await workspaceRoots();
    const deletedAt = "2026-07-28T12:00:00.000Z";
    const pool = new DeletePool({
      name: "missing.html",
      parentFolderId: null,
      deletedAt,
      sessionCwdPath: roots.projectRoot,
    });
    pool.deleteAuthority = WORKSPACE_DELETE_AUTHORITY.workspaceScan;
    const handlers = handlersFor(pool, roots.artifactsRoot);

    const response = await handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx);

    expect(response.status).toBe(204);
    expect(pool.lockSql).not.toContain("deleted_at IS NULL");
    expect(pool.updateSql).toContain("COALESCE(deleted_at, NOW())");
    expect(pool.deleteAuthority).toBe(WORKSPACE_DELETE_AUTHORITY.user);
    expect(pool.activityCount).toBe(0);
  });

  test("fails closed when session-owned root provenance cannot be resolved", async () => {
    const roots = await workspaceRoots();
    const pool = new DeletePool({ name: "missing.html", parentFolderId: null });
    const handlers = handlersFor(pool, roots.artifactsRoot);

    await expect(handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx)).rejects.toThrow("source session");

    expect(pool.deleted).toBe(false);
  });

  test("ordinary uploads never delete a same-name workspace file", async () => {
    const roots = await workspaceRoots();
    await writeFile(join(roots.projectRoot, "about.html"), "workspace", "utf8");
    const pool = new DeletePool({
      name: "about.html",
      parentFolderId: null,
      sourceKind: null,
      sourcePath: null,
      workspaceModelEnabled: true,
    });
    const handlers = handlersFor(pool, roots.artifactsRoot);

    const response = await handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx);

    expect(response.status).toBe(204);
    expect(pool.deleted).toBe(true);
    expect(await readFile(join(roots.projectRoot, "about.html"), "utf8")).toBe("workspace");
  });

  test("durable rename and move still unlink the original metadata source path", async () => {
    const roots = await workspaceRoots();
    await writeFile(join(roots.projectRoot, "pages", "about.html"), "original", "utf8");
    await mkdir(join(roots.projectRoot, "archive"));
    await writeFile(join(roots.projectRoot, "archive", "renamed.html"), "unrelated", "utf8");
    const pool = new DeletePool({
      name: "renamed.html",
      parentFolderId: "folder-archive",
      sourcePath: "pages/about.html",
      sessionCwdPath: roots.projectRoot,
      workspaceModelEnabled: true,
    });
    const handlers = handlersFor(pool, roots.artifactsRoot);

    const response = await handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx);

    expect(response.status).toBe(204);
    await expect(readFile(join(roots.projectRoot, "pages", "about.html"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readFile(join(roots.projectRoot, "archive", "renamed.html"), "utf8")).toBe("unrelated");
  });

  test("an UPDATE failure leaves the live workspace file unchanged", async () => {
    const roots = await workspaceRoots();
    await writeFile(join(roots.projectRoot, "pages", "about.html"), "live before delete", "utf8");
    const pool = new DeletePool({
      name: "about.html",
      parentFolderId: null,
      sourcePath: "pages/about.html",
      sessionCwdPath: roots.projectRoot,
      failUpdate: true,
    });
    const handlers = handlersFor(pool, roots.artifactsRoot, new RestoreStorage("durable about"));

    await expect(handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx)).rejects.toThrow(
      "delete update failed",
    );

    expect(pool.file.deleted_at).toBeNull();
    expect(await readFile(join(roots.projectRoot, "pages", "about.html"), "utf8")).toBe("live before delete");
  });

  test("a pre-unlink failure preserves divergent live bytes instead of restoring an older durable version", async () => {
    const roots = await workspaceRoots();
    const livePath = join(roots.projectRoot, "pages", "about.html");
    await writeFile(livePath, "new unsynced live bytes", "utf8");
    const pool = new DeletePool({
      name: "about.html",
      parentFolderId: null,
      sourcePath: "pages/about.html",
      sessionCwdPath: roots.projectRoot,
      checksum: null,
    });
    const storage = new RestoreStorage("durable about");
    storage.failGet = true;
    const handlers = handlersFor(pool, roots.artifactsRoot, storage, undefined, () => {
      throw new Error("unlink failed before apply");
    });

    await expect(handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx)).rejects.toThrow(
      "unlink failed before apply",
    );

    expect(pool.file.deleted_at).toBeNull();
    expect(pool.reconciliationSawReleasedClient).toBe(true);
    expect(storage.getCount).toBe(0);
    expect(await readFile(livePath, "utf8")).toBe("new unsynced live bytes");
  });

  test("a COMMIT failure before apply restores the authoritative live bytes and remains retryable", async () => {
    const roots = await workspaceRoots();
    await writeFile(join(roots.projectRoot, "pages", "about.html"), "live before delete", "utf8");
    const pool = new DeletePool({
      name: "about.html",
      parentFolderId: null,
      sourcePath: "pages/about.html",
      sessionCwdPath: roots.projectRoot,
      commitMode: "throw_before",
    });
    const handlers = handlersFor(pool, roots.artifactsRoot, new RestoreStorage("durable about"));

    await expect(handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx)).rejects.toThrow(
      "delete commit failed before apply",
    );

    expect(pool.file.deleted_at).toBeNull();
    expect(pool.reconciliationSawReleasedClient).toBe(true);
    expect(pool.releaseCount).toBe(1);
    expect(await readFile(join(roots.projectRoot, "pages", "about.html"), "utf8")).toBe("durable about");

    pool.commitMode = "ok";
    expect((await handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx)).status).toBe(204);
    expect(pool.file.deleted_at).toBeString();
    expect(pool.reconciliationSawReleasedClient).toBe(true);
    expect(pool.releaseCount).toBe(2);
    await expect(readFile(join(roots.projectRoot, "pages", "about.html"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  test("a COMMIT applied-then-error converges to the requested tombstone and returns idempotent success", async () => {
    const roots = await workspaceRoots();
    await writeFile(join(roots.projectRoot, "pages", "about.html"), "live before delete", "utf8");
    const pool = new DeletePool({
      name: "about.html",
      parentFolderId: null,
      sourcePath: "pages/about.html",
      sessionCwdPath: roots.projectRoot,
      commitMode: "apply_then_throw",
    });
    const handlers = handlersFor(pool, roots.artifactsRoot, new RestoreStorage("durable about"));

    expect((await handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx)).status).toBe(204);
    expect(pool.file.deleted_at).toBeString();
    expect(pool.reconciliationSawReleasedClient).toBe(true);
    expect(pool.releaseCount).toBe(1);
    await expect(readFile(join(roots.projectRoot, "pages", "about.html"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });

    pool.commitMode = "ok";
    expect((await handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx)).status).toBe(204);
  });

  test("active compensation never clobbers a concurrent writer that appears while durable bytes load", async () => {
    const roots = await workspaceRoots();
    const livePath = join(roots.projectRoot, "pages", "about.html");
    await writeFile(livePath, "live before delete", "utf8");
    const pool = new DeletePool({
      name: "about.html",
      parentFolderId: null,
      sourcePath: "pages/about.html",
      sessionCwdPath: roots.projectRoot,
      commitMode: "throw_before",
    });
    const storage = new RestoreStorage("durable about");
    storage.beforeGet = async () => {
      await writeFile(livePath, "concurrent divergent bytes", "utf8");
    };
    const handlers = handlersFor(pool, roots.artifactsRoot, storage);

    await expect(handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx)).rejects.toThrow(
      "delete commit failed before apply",
    );

    expect(pool.file.deleted_at).toBeNull();
    expect(pool.reconciliationSawReleasedClient).toBe(true);
    expect(await readFile(livePath, "utf8")).toBe("concurrent divergent bytes");
  });

  test("a failed COMMIT reconciliation surfaces the named partial-state error", async () => {
    const roots = await workspaceRoots();
    await writeFile(join(roots.projectRoot, "pages", "about.html"), "live before delete", "utf8");
    const pool = new DeletePool({
      name: "about.html",
      parentFolderId: null,
      sourcePath: "pages/about.html",
      sessionCwdPath: roots.projectRoot,
      commitMode: "throw_before",
    });
    const storage = new RestoreStorage("durable about");
    storage.failGet = true;
    const handlers = handlersFor(pool, roots.artifactsRoot, storage);

    const failure = await handlers
      .deleteFile(new Request(`http://x/files/${fileId}`), ctx)
      .then(() => null)
      .catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: WORKSPACE_LIFECYCLE_PARTIAL_STATE_ERROR_CODE });
    expect(pool.file.deleted_at).toBeNull();
  });

  test("a post-unlink cleanup failure restores authoritative bytes after releasing a max-one client", async () => {
    const roots = await workspaceRoots();
    await writeFile(join(roots.projectRoot, "pages", "about.html"), "live before delete", "utf8");
    const pool = new DeletePool({
      name: "about.html",
      parentFolderId: null,
      sourcePath: "pages/about.html",
      sessionCwdPath: roots.projectRoot,
    });
    const handlers = handlersFor(
      pool,
      roots.artifactsRoot,
      new RestoreStorage("durable about"),
      closeWorkspaceRootWithOneFailure("delete root close failed"),
    );

    await expect(handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx)).rejects.toThrow(
      "delete root close failed",
    );

    expect(pool.file.deleted_at).toBeNull();
    expect(pool.reconciliationSawReleasedClient).toBe(true);
    expect(pool.releaseCount).toBe(1);
    expect(await readFile(join(roots.projectRoot, "pages", "about.html"), "utf8")).toBe("durable about");
  });

  async function workspaceRoots(): Promise<{
    artifactsRoot: string;
    taskRoot: string;
    projectRoot: string;
  }> {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "files-mutation-artifacts-"));
    cleanupRoots.push(artifactsRoot);
    const taskRoot = resolveTaskWorkspacePath(sourceTaskId, artifactsRoot);
    const projectRoot = resolveProjectWorkspacePath(projectId, artifactsRoot);
    await mkdir(join(taskRoot, "pages"), { recursive: true });
    await mkdir(join(projectRoot, "pages"), { recursive: true });
    return { artifactsRoot, taskRoot, projectRoot };
  }
});

describe("createFileMutationHandlers restoreFile", () => {
  const cleanupRoots: string[] = [];

  afterEach(async () => {
    await Promise.all(cleanupRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  test("requires an exact tombstone receipt", async () => {
    const roots = await workspaceRoots(cleanupRoots);
    const storage = new RestoreStorage("durable about");
    const pool = new RestorePool(roots.projectRoot);
    const handlers = handlersFor(pool, roots.artifactsRoot, storage);

    await expect(handlers.restoreFile(new Request(`http://x/files/${fileId}/restore`), ctx)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });

    expect(storage.getCount).toBe(0);
    expect(pool.file.deleted_at).toBe(restoreDeletedAt);
  });

  test("rehydrates synchronized durable bytes before clearing the tombstone", async () => {
    const roots = await workspaceRoots(cleanupRoots);
    const storage = new RestoreStorage("durable about");
    const pool = new RestorePool(roots.projectRoot);
    const handlers = handlersFor(pool, roots.artifactsRoot, storage);

    const response = await handlers.restoreFile(restoreRequest(), ctx);

    expect(response.status).toBe(200);
    expect(await readFile(join(roots.projectRoot, "pages", "about.html"), "utf8")).toBe("durable about");
    expect(pool.file.deleted_at).toBeNull();
    expect(pool.file.metadata.workspace_delete_authority).toBeUndefined();
  });

  test("rejects a tombstone already claimed for purge before reading durable bytes", async () => {
    const roots = await workspaceRoots(cleanupRoots);
    const storage = new RestoreStorage("durable about");
    const pool = new RestorePool(roots.projectRoot, { purgeStartedAt: "2026-08-02T12:30:00.000Z" });
    const handlers = handlersFor(pool, roots.artifactsRoot, storage);

    await expect(handlers.restoreFile(restoreRequest(), ctx)).rejects.toMatchObject({
      code: "FILE_RESTORE_CONFLICT",
      reason: "expired_tombstone",
    });

    expect(storage.getCount).toBe(0);
    expect(pool.file.deleted_at).toBeString();
    expect(pool.lockSql).toContain("pf.purge_started_at::text");
  });

  test("leaves the row tombstoned when synchronized durable bytes cannot be loaded", async () => {
    const roots = await workspaceRoots(cleanupRoots);
    const storage = new RestoreStorage("durable about");
    storage.failGet = true;
    const pool = new RestorePool(roots.projectRoot);
    const handlers = handlersFor(pool, roots.artifactsRoot, storage);

    await expect(handlers.restoreFile(restoreRequest(), ctx)).rejects.toThrow("storage unavailable");

    expect(pool.file.deleted_at).toBeString();
    await expect(readFile(join(roots.projectRoot, "pages", "about.html"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  test("rejects an oversized storage stream before publishing workspace bytes", async () => {
    const roots = await workspaceRoots(cleanupRoots);
    const pool = new RestorePool(roots.projectRoot);
    const handlers = handlersFor(pool, roots.artifactsRoot, new RestoreStorage("durable about!"));

    await expect(handlers.restoreFile(restoreRequest(), ctx)).rejects.toThrow("byte length exceeds");

    expect(pool.file.deleted_at).toBeString();
    await expect(readFile(join(roots.projectRoot, "pages", "about.html"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  test("rejects a durable regular file above the shared sync policy before opening its stream", async () => {
    const roots = await workspaceRoots(cleanupRoots);
    const storage = new RestoreStorage("must not read");
    const pool = new RestorePool(roots.projectRoot, { sizeBytes: DEFAULT_WORKSPACE_FILE_MAX_BYTES + 1 });
    const handlers = handlersFor(pool, roots.artifactsRoot, storage);

    await expect(handlers.restoreFile(restoreRequest(), ctx)).rejects.toThrow("exceeds the sync limit");

    expect(storage.getCount).toBe(0);
    expect(pool.file.deleted_at).toBeString();
  });

  test("rejects same-length storage corruption before publishing workspace bytes", async () => {
    const roots = await workspaceRoots(cleanupRoots);
    const pool = new RestorePool(roots.projectRoot);
    const handlers = handlersFor(pool, roots.artifactsRoot, new RestoreStorage("corrupt about"));

    await expect(handlers.restoreFile(restoreRequest(), ctx)).rejects.toThrow("checksum mismatch");

    expect(pool.file.deleted_at).toBeString();
    await expect(readFile(join(roots.projectRoot, "pages", "about.html"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  test("fails closed when a workspace parent is a symlink", async () => {
    const roots = await workspaceRoots(cleanupRoots);
    const outside = await mkdtemp(join(tmpdir(), "files-restore-outside-"));
    cleanupRoots.push(outside);
    await writeFile(join(outside, "about.html"), "outside", "utf8");
    await rm(join(roots.projectRoot, "pages"), { recursive: true });
    await symlink(outside, join(roots.projectRoot, "pages"));
    const pool = new RestorePool(roots.projectRoot);
    const handlers = handlersFor(pool, roots.artifactsRoot, new RestoreStorage("durable about"));

    await expect(handlers.restoreFile(restoreRequest(), ctx)).rejects.toThrow();

    expect(pool.file.deleted_at).toBeString();
    expect(await readFile(join(outside, "about.html"), "utf8")).toBe("outside");
  });

  test("fails closed when a parent is swapped to a symlink while durable bytes load", async () => {
    const roots = await workspaceRoots(cleanupRoots);
    const outside = await mkdtemp(join(tmpdir(), "files-restore-outside-"));
    cleanupRoots.push(outside);
    await writeFile(join(outside, "about.html"), "outside", "utf8");
    const storage = new RestoreStorage("durable about");
    storage.beforeGet = async () => {
      await rm(join(roots.projectRoot, "pages"), { recursive: true });
      await symlink(outside, join(roots.projectRoot, "pages"));
    };
    const pool = new RestorePool(roots.projectRoot);
    const handlers = handlersFor(pool, roots.artifactsRoot, storage);

    await expect(handlers.restoreFile(restoreRequest(), ctx)).rejects.toThrow();

    expect(pool.file.deleted_at).toBeString();
    expect(await readFile(join(outside, "about.html"), "utf8")).toBe("outside");
  });

  test("keeps the write bound to the claimed root inode if its path is swapped while bytes load", async () => {
    const roots = await workspaceRoots(cleanupRoots);
    const movedRoot = `${roots.projectRoot}-moved`;
    const storage = new RestoreStorage("durable about");
    storage.beforeGet = async () => {
      await rename(roots.projectRoot, movedRoot);
      await mkdir(join(roots.projectRoot, "pages"), { recursive: true });
      await writeFile(join(roots.projectRoot, "pages", "about.html"), "replacement", "utf8");
    };
    const pool = new RestorePool(roots.projectRoot);
    const handlers = handlersFor(pool, roots.artifactsRoot, storage);

    const response = await handlers.restoreFile(restoreRequest(), ctx);

    expect(response.status).toBe(200);
    expect(await readFile(join(movedRoot, "pages", "about.html"), "utf8")).toBe("durable about");
    expect(await readFile(join(roots.projectRoot, "pages", "about.html"), "utf8")).toBe("replacement");
  });

  /**
   * The mirror of "a deleted chat attachment leaves the canonical workspace on
   * disk". Delete takes the attachment off the project root, so undoing that
   * delete has to put it back: `POST /api/files/:id/restore` is a real route a
   * user reaches from the Files page, not a re-upload. Without this the Files
   * list shows the attachment restored while the next agent turn still cannot
   * read it — the same divergence the delete side exists to prevent, pointing
   * the other way.
   */
  test("a restored chat attachment is written back to the canonical workspace", async () => {
    const roots = await workspaceRoots(cleanupRoots);
    const storage = new RestoreStorage("attachment bytes");
    const pool = new RestorePool(roots.projectRoot, {
      attachment: { name: "brief.pdf", sourcePath: "brief.pdf", contents: "attachment bytes" },
    });
    const handlers = handlersFor(pool, roots.artifactsRoot, storage);

    const response = await handlers.restoreFile(restoreRequest(), ctx);

    expect(response.status).toBe(200);
    expect(await readFile(join(roots.projectRoot, "brief.pdf"), "utf8")).toBe("attachment bytes");
    expect(pool.file.deleted_at).toBeNull();
  });

  test("ordinary uploads restore only the durable row", async () => {
    const roots = await workspaceRoots(cleanupRoots);
    const storage = new RestoreStorage("must not read");
    const pool = new RestorePool(roots.projectRoot, { synchronized: false });
    const handlers = handlersFor(pool, roots.artifactsRoot, storage);

    const response = await handlers.restoreFile(restoreRequest(), ctx);

    expect(response.status).toBe(200);
    expect(storage.getCount).toBe(0);
    expect(pool.file.deleted_at).toBeNull();
  });

  test("an UPDATE failure leaves synchronized workspace bytes absent", async () => {
    const roots = await workspaceRoots(cleanupRoots);
    const pool = new RestorePool(roots.projectRoot, { failUpdate: true });
    const handlers = handlersFor(pool, roots.artifactsRoot, new RestoreStorage("durable about"));

    await expect(handlers.restoreFile(restoreRequest(), ctx)).rejects.toThrow("restore update failed");

    expect(pool.file.deleted_at).toBeString();
    await expect(readFile(join(roots.projectRoot, "pages", "about.html"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  test("a COMMIT failure before apply removes published bytes and remains retryable", async () => {
    const roots = await workspaceRoots(cleanupRoots);
    const pool = new RestorePool(roots.projectRoot, { commitMode: "throw_before" });
    const handlers = handlersFor(pool, roots.artifactsRoot, new RestoreStorage("durable about"));

    await expect(handlers.restoreFile(restoreRequest(), ctx)).rejects.toThrow("restore commit failed before apply");

    expect(pool.file.deleted_at).toBeString();
    expect(pool.reconciliationSawReleasedClient).toBe(true);
    expect(pool.releaseCount).toBe(1);
    await expect(readFile(join(roots.projectRoot, "pages", "about.html"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });

    pool.commitMode = "ok";
    expect((await handlers.restoreFile(restoreRequest(), ctx)).status).toBe(200);
    expect(pool.file.deleted_at).toBeNull();
    expect(pool.releaseCount).toBe(2);
    expect(await readFile(join(roots.projectRoot, "pages", "about.html"), "utf8")).toBe("durable about");
  });

  test("a COMMIT applied-then-error converges to active durable bytes and returns success", async () => {
    const roots = await workspaceRoots(cleanupRoots);
    const pool = new RestorePool(roots.projectRoot, { commitMode: "apply_then_throw" });
    const handlers = handlersFor(pool, roots.artifactsRoot, new RestoreStorage("durable about"));

    expect((await handlers.restoreFile(restoreRequest(), ctx)).status).toBe(200);
    expect(pool.file.deleted_at).toBeNull();
    expect(pool.reconciliationSawReleasedClient).toBe(true);
    expect(pool.releaseCount).toBe(1);
    expect(await readFile(join(roots.projectRoot, "pages", "about.html"), "utf8")).toBe("durable about");
  });

  test("a post-write cleanup failure removes bytes after releasing a max-one client", async () => {
    const roots = await workspaceRoots(cleanupRoots);
    const pool = new RestorePool(roots.projectRoot);
    const handlers = handlersFor(
      pool,
      roots.artifactsRoot,
      new RestoreStorage("durable about"),
      closeWorkspaceRootWithOneFailure("restore root close failed"),
    );

    await expect(handlers.restoreFile(restoreRequest(), ctx)).rejects.toThrow("restore root close failed");

    expect(pool.file.deleted_at).toBeString();
    expect(pool.reconciliationSawReleasedClient).toBe(true);
    expect(pool.releaseCount).toBe(1);
    await expect(readFile(join(roots.projectRoot, "pages", "about.html"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

function handlersFor(
  pool: DeletePool | RestorePool,
  artifactsRoot: string,
  storage?: StorageDriver,
  closeWorkspaceRoot?: (root: FileHandle) => Promise<void>,
  unlinkWorkspaceEntry?: (rootFd: number, relativePath: string) => boolean,
) {
  return createFileMutationHandlers({
    pool: pool as never,
    fileIdFromUrl: () => fileId,
    loadFile: async () => pool.file as never,
    artifactsRoot,
    storage,
    closeWorkspaceRoot,
    unlinkWorkspaceEntry,
  });
}

async function workspaceRoots(cleanupRoots: string[]): Promise<{
  artifactsRoot: string;
  taskRoot: string;
  projectRoot: string;
}> {
  const artifactsRoot = await mkdtemp(join(tmpdir(), "files-mutation-artifacts-"));
  cleanupRoots.push(artifactsRoot);
  const taskRoot = resolveTaskWorkspacePath(sourceTaskId, artifactsRoot);
  const projectRoot = resolveProjectWorkspacePath(projectId, artifactsRoot);
  await mkdir(join(taskRoot, "pages"), { recursive: true });
  await mkdir(join(projectRoot, "pages"), { recursive: true });
  return { artifactsRoot, taskRoot, projectRoot };
}

class DeletePool {
  deleted = false;
  deleteAuthority: string | null = null;
  lockSql = "";
  updateSql = "";
  activityCount = 0;
  workspaceModeLookupCount = 0;
  commitMode: CommitMode;
  reconciliationSawReleasedClient = false;
  releaseCount = 0;
  readonly file: {
    id: string;
    project_id: string;
    name: string;
    parent_folder_id: string | null;
    deleted_at: string | null;
    purge_started_at: string | null;
    purpose: string | null;
    metadata: Record<string, string>;
    current_storage_path: string;
    current_size_bytes: string;
    current_checksum_sha256: string | null;
    mime_type: string;
  };

  private readonly live: boolean;
  private readonly sessionCwdPath: string | null;
  private readonly workspaceModelEnabled: boolean;
  /** How many times the delete took the database fence's admission marker. */
  projectionMarkerTaken = 0;
  private readonly failUpdate: boolean;
  private pendingDelete = false;
  private pendingDeleteAuthority: string | null = null;

  constructor(input: {
    name: string;
    parentFolderId: string | null;
    live?: boolean;
    deletedAt?: string | null;
    sourceKind?: string | null;
    sourcePath?: string | null;
    purpose?: string | null;
    sessionId?: string | null;
    sessionCwdPath?: string | null;
    workspaceModelEnabled?: boolean;
    failUpdate?: boolean;
    commitMode?: CommitMode;
    checksum?: string | null;
  }) {
    this.live = input.live ?? true;
    this.sessionCwdPath = input.sessionCwdPath ?? null;
    this.workspaceModelEnabled = input.workspaceModelEnabled ?? true;
    this.failUpdate = input.failUpdate ?? false;
    this.commitMode = input.commitMode ?? "ok";
    const sourceKind = input.sourceKind === undefined ? "agent_write" : input.sourceKind;
    const sourcePath = input.sourcePath === undefined ? input.name : input.sourcePath;
    this.file = {
      id: fileId,
      project_id: projectId,
      name: input.name,
      parent_folder_id: input.parentFolderId,
      purge_started_at: null,
      deleted_at: input.deletedAt ?? null,
      purpose: input.purpose ?? null,
      metadata:
        sourceKind && sourcePath
          ? {
              source_kind: sourceKind,
              source_path: sourcePath,
              task_id: sourceTaskId,
              ...(input.sessionId === null ? {} : { session_id: input.sessionId ?? sourceSessionId }),
            }
          : {},
      current_storage_path: "durable/about.html",
      current_size_bytes: String(Buffer.byteLength("durable about")),
      current_checksum_sha256:
        input.checksum === undefined ? createHash("sha256").update("durable about").digest("hex") : input.checksum,
      mime_type: "text/html",
    };
  }

  async query<T>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    return this.handle<T>(sql, params);
  }

  async connect() {
    return {
      query: <T>(sql: string, params: unknown[] = []) => this.handle<T>(sql, params),
      release: () => {
        this.releaseCount += 1;
      },
    };
  }

  private async handle<T>(sql: string, params: unknown[]): Promise<{ rows: T[]; rowCount: number }> {
    if (sql === "BEGIN") return { rows: [], rowCount: 0 };
    if (sql === "ROLLBACK") {
      this.pendingDelete = false;
      this.pendingDeleteAuthority = null;
      return { rows: [], rowCount: 0 };
    }
    if (sql === "COMMIT") {
      if (this.commitMode === "throw_before") {
        this.pendingDelete = false;
        this.pendingDeleteAuthority = null;
        throw new Error("delete commit failed before apply");
      }
      this.applyPendingDelete();
      if (this.commitMode === "apply_then_throw") throw new Error("delete commit failed after apply");
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("FROM project_files") && sql.includes("FOR UPDATE")) {
      this.lockSql = sql;
      return {
        rows: this.live ? [this.file as T] : [],
        rowCount: this.live ? 1 : 0,
      };
    }
    if (sql.includes("FROM project_files pf") && sql.includes("current_storage_path")) {
      if (this.releaseCount !== 1) throw new Error("max-one pool query started before transaction client release");
      this.reconciliationSawReleasedClient = true;
      return {
        rows: this.live ? [this.file as T] : [],
        rowCount: this.live ? 1 : 0,
      };
    }
    if (sql.includes("SELECT id FROM tasks") && sql.includes("project_id = $2")) {
      const matches = params[0] === sourceTaskId && params[1] === projectId;
      return { rows: matches ? ([{ id: sourceTaskId }] as T[]) : [], rowCount: matches ? 1 : 0 };
    }
    if (sql.includes("FROM agent_sessions") && sql.includes("cwd_path")) {
      const matches = params[0] === sourceSessionId && params[1] === sourceTaskId && this.sessionCwdPath;
      return {
        rows: matches ? ([{ cwd_path: this.sessionCwdPath }] as T[]) : [],
        rowCount: matches ? 1 : 0,
      };
    }
    if (sql.includes("SELECT t.project_id, p.workspace_model_enabled")) {
      this.workspaceModeLookupCount += 1;
      return {
        rows: [
          {
            project_id: projectId,
            workspace_model_enabled: this.workspaceModelEnabled,
          },
        ] as T[],
        rowCount: 1,
      };
    }
    if (sql.includes("UPDATE project_files") && sql.includes("metadata = metadata ||")) {
      if (this.failUpdate) throw new Error("delete update failed");
      this.updateSql = sql;
      this.pendingDelete = true;
      this.pendingDeleteAuthority = typeof params[3] === "string" ? params[3] : null;
      return { rows: [this.file as T], rowCount: 1 };
    }
    // deleteFile asks whether the project is in shared workspace mode, and takes
    // the database fence's admission marker only when it is.
    if (sql.includes("SELECT workspace_model_enabled FROM projects")) {
      return { rows: [{ workspace_model_enabled: this.workspaceModelEnabled } as unknown as T], rowCount: 1 };
    }
    if (sql.includes("set_config")) {
      this.projectionMarkerTaken += 1;
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("INSERT INTO project_activity_events")) {
      this.activityCount += 1;
      return { rows: [], rowCount: 0 };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }

  private applyPendingDelete(): void {
    if (!this.pendingDelete) return;
    this.pendingDelete = false;
    this.deleted = true;
    this.file.deleted_at ??= "2026-07-28T13:00:00.000Z";
    this.deleteAuthority = this.pendingDeleteAuthority;
    if (this.pendingDeleteAuthority) {
      this.file.metadata.workspace_delete_authority = this.pendingDeleteAuthority;
    }
    this.pendingDeleteAuthority = null;
  }
}

class RestorePool {
  readonly file: {
    id: string;
    project_id: string;
    name: string;
    parent_folder_id: null;
    deleted_at: string | null;
    purge_started_at: string | null;
    purpose: string | null;
    metadata: Record<string, string>;
    current_storage_path: string;
    current_size_bytes: string;
    current_checksum_sha256: string;
    mime_type: string;
  };

  commitMode: CommitMode;
  lockSql = "";
  reconciliationSawReleasedClient = false;
  releaseCount = 0;
  private readonly failUpdate: boolean;
  private pendingRestore = false;

  constructor(
    private readonly sessionCwdPath: string,
    options: {
      synchronized?: boolean;
      sizeBytes?: number;
      failUpdate?: boolean;
      commitMode?: CommitMode;
      purgeStartedAt?: string;
      /** Shape the row as a chat attachment: a project-root leaf, no sync origin. */
      attachment?: { name: string; sourcePath: string; contents: string };
    } = {},
  ) {
    this.failUpdate = options.failUpdate ?? false;
    this.commitMode = options.commitMode ?? "ok";
    const attachment = options.attachment;
    const durable = attachment?.contents ?? "durable about";
    this.file = {
      id: fileId,
      project_id: projectId,
      name: attachment?.name ?? "about.html",
      parent_folder_id: null,
      deleted_at: "2026-07-28T12:00:00.000Z",
      purge_started_at: options.purgeStartedAt ?? null,
      purpose: attachment ? CHAT_ATTACHMENT_UPLOAD_PURPOSE : null,
      metadata: attachment
        ? {
            // A chat attachment carries no task_id, so it is deliberately not a
            // WORKSPACE_SYNC_SOURCE_KIND: the sync-origin path cannot mirror it.
            source_kind: CHAT_ATTACHMENT_UPLOAD_PURPOSE,
            source_path: attachment.sourcePath,
            workspace_delete_authority: WORKSPACE_DELETE_AUTHORITY.user,
          }
        : options.synchronized === false
          ? { workspace_delete_authority: WORKSPACE_DELETE_AUTHORITY.user }
          : {
              source_kind: "agent_write",
              source_path: "pages/about.html",
              task_id: sourceTaskId,
              session_id: sourceSessionId,
              workspace_delete_authority: WORKSPACE_DELETE_AUTHORITY.user,
            },
      current_storage_path: "durable/about.html",
      current_size_bytes: String(options.sizeBytes ?? Buffer.byteLength(durable)),
      current_checksum_sha256: createHash("sha256").update(durable).digest("hex"),
      mime_type: attachment ? "application/pdf" : "text/html",
    };
  }

  async query<T>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    return this.handle<T>(sql, params);
  }

  async connect() {
    return {
      query: <T>(sql: string, params: unknown[] = []) => this.handle<T>(sql, params),
      release: () => {
        this.releaseCount += 1;
      },
    };
  }

  private async handle<T>(sql: string, params: unknown[]): Promise<{ rows: T[]; rowCount: number }> {
    if (sql === "BEGIN") return { rows: [], rowCount: 0 };
    if (sql === "ROLLBACK") {
      this.pendingRestore = false;
      return { rows: [], rowCount: 0 };
    }
    if (sql === "COMMIT") {
      if (this.commitMode === "throw_before") {
        this.pendingRestore = false;
        throw new Error("restore commit failed before apply");
      }
      this.applyPendingRestore();
      if (this.commitMode === "apply_then_throw") throw new Error("restore commit failed after apply");
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("FROM project_files") && sql.includes("FOR UPDATE")) {
      this.lockSql = sql;
      return { rows: [this.file as T], rowCount: 1 };
    }
    if (sql.includes("FROM project_files pf") && sql.includes("current_storage_path")) {
      if (this.releaseCount !== 1) throw new Error("max-one pool query started before transaction client release");
      this.reconciliationSawReleasedClient = true;
      return { rows: [this.file as T], rowCount: 1 };
    }
    if (sql.includes("SELECT id FROM tasks") && sql.includes("project_id = $2")) {
      return { rows: [{ id: sourceTaskId } as T], rowCount: 1 };
    }
    if (sql.includes("FROM agent_sessions") && sql.includes("cwd_path")) {
      return { rows: [{ cwd_path: this.sessionCwdPath } as T], rowCount: 1 };
    }
    if (
      sql.includes("FROM project_files") &&
      sql.includes("active_name_collision") === false &&
      sql.includes("lower(name)")
    ) {
      return { rows: [], rowCount: 0 };
    }
    // restoreFile asks whether the project is in shared workspace mode, and takes
    // the database fence's admission marker when it is. These cases all model a
    // flag-off project, so no marker is taken.
    if (sql.includes("SELECT workspace_model_enabled FROM projects")) {
      return { rows: [{ workspace_model_enabled: false } as unknown as T], rowCount: 1 };
    }
    if (sql.includes("UPDATE project_files") && sql.includes("SET deleted_at = NULL")) {
      if (this.failUpdate) throw new Error("restore update failed");
      this.pendingRestore = true;
      return { rows: [this.file as T], rowCount: 1 };
    }
    throw new Error(`unexpected SQL: ${sql}; params=${JSON.stringify(params)}`);
  }

  private applyPendingRestore(): void {
    if (!this.pendingRestore) return;
    this.pendingRestore = false;
    this.file.deleted_at = null;
    delete this.file.metadata.workspace_delete_authority;
  }
}

type CommitMode = "ok" | "throw_before" | "apply_then_throw";

function closeWorkspaceRootWithOneFailure(message: string): (root: FileHandle) => Promise<void> {
  let failed = false;
  return async (root) => {
    await root.close();
    if (!failed) {
      failed = true;
      throw new Error(message);
    }
  };
}

class RestoreStorage implements StorageDriver {
  readonly kind = "local" as const;
  failGet = false;
  getCount = 0;
  beforeGet?: () => Promise<void>;

  constructor(private readonly value: string) {}

  async put(_key: string, _stream: ReadableStream, _opts: PutOptions): Promise<PutResult> {
    return { etag: "unused" };
  }

  async getStream(_key: string, _range?: Range): Promise<ReadableStream> {
    this.getCount += 1;
    await this.beforeGet?.();
    if (this.failGet) throw new Error("storage unavailable");
    const stream = new Response(this.value).body;
    if (!stream) throw new Error("missing restore stream");
    return stream;
  }

  async head(_key: string): Promise<HeadResult | null> {
    return null;
  }
  async delete(_key: string): Promise<void> {}
  async copy(_srcKey: string, _dstKey: string): Promise<void> {}
}

// User job: on a project VM project the Drive is the one tree. Deleting or
// restoring a file in Files changes the Drive and the row only; the stale host
// folder is never touched, so a gone host session cannot refuse the change.
describe("createFileMutationHandlers on a Drive project", () => {
  const cleanupRoots: string[] = [];

  afterEach(async () => {
    configureDriveWriteThrough(null);
    await Promise.all(cleanupRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  function onDrive(bootstrapped: boolean) {
    const fake = createFakeProjectDriveAccess({ bootstrapped });
    configureDriveWriteThrough({
      access: fake.access,
      isProjectOnDrive: async () => true,
      holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
      refreshMirror: async () => {},
      proxyOrigin: "https://worker.somic.test",
    });
    return fake;
  }

  test("a delete whose host source session is gone still deletes, without touching the host folder", async () => {
    const roots = await workspaceRoots(cleanupRoots);
    await writeFile(join(roots.projectRoot, "missing.html"), "stale host", "utf8");
    onDrive(true);
    const pool = new DeletePool({ name: "missing.html", parentFolderId: null });
    const handlers = handlersFor(pool, roots.artifactsRoot);

    const response = await handlers.deleteFile(new Request(`http://x/files/${fileId}`), ctx);

    expect(response.status).toBe(204);
    expect(pool.deleted).toBe(true);
    expect(await readFile(join(roots.projectRoot, "missing.html"), "utf8")).toBe("stale host");
  });

  test("a restore never writes the stale host folder", async () => {
    const roots = await workspaceRoots(cleanupRoots);
    onDrive(false);
    const storage = new RestoreStorage("durable about");
    const pool = new RestorePool(roots.projectRoot);
    const handlers = handlersFor(pool, roots.artifactsRoot, storage);

    const response = await handlers.restoreFile(restoreRequest(), ctx);

    expect(response.status).toBe(200);
    expect(pool.file.deleted_at).toBeNull();
    await expect(readFile(join(roots.projectRoot, "pages", "about.html"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
