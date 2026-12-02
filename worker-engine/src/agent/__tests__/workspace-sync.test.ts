import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { fstatSync, linkSync, mkdirSync, renameSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AmbiguousSitePublishAssetsError } from "@/api/lib/site-auto-publish.ts";
import type { ProjectAccessContext } from "@/api/middleware/project-access.ts";
import { createFileMutationHandlers } from "@/api/routes/files-mutation-handlers.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectEventBus } from "@/events/project-event-bus.ts";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import type { HeadResult, PutOptions, PutResult, Range, StorageDriver } from "@/storage/driver.ts";
import { DIRECTORY_OPEN_FLAGS } from "../directory-fd.ts";
import { createTurnTimingMarks } from "../turn-timing.ts";
import { listWorkspaceFiles, listWorkspaceFilesAt, seedWorkspace } from "../workspace.ts";
import { WORKSPACE_DELETE_AUTHORITY, WORKSPACE_DELETE_AUTHORITY_METADATA_KEY } from "../workspace-deletion-contract.ts";
import {
  DEFAULT_WORKSPACE_FILE_MAX_BYTES,
  GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES,
} from "../workspace-file-limits.ts";
import { compileWorkspaceIgnoreEntries } from "../workspace-ignore-rules.ts";
import { workspaceSeedSha256 } from "../workspace-seed-file.ts";
import { WORKSPACE_SEED_STATE_PROVIDER_OPTION, type WorkspaceSeedState } from "../workspace-seed-state.ts";
import {
  buildSiteAutoPublishFailureNotice,
  countPublishedSiteUpdates,
  readWorkspaceFileForSyncAt,
  shouldSyncWorkspaceFile,
  summarizeSiteAutoPublishFailures,
  syncWorkspaceFileToProjectFiles,
  syncWorkspaceToProjectFiles,
  syncWorkspaceToProjectFilesAndPublishReady,
  WORKSPACE_DURABLE_READ_PROVENANCE,
  WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY,
} from "../workspace-sync.ts";
import { createRaceHarness } from "./race-harness.ts";

let root: string;
let workspaceParent: string;

beforeEach(async () => {
  workspaceParent = await mkdtemp(join(tmpdir(), "agent-workspace-sync-"));
  root = join(workspaceParent, "projects", FakePool.projectId);
  await mkdir(join(root, "pages"), { recursive: true });
  await mkdir(join(root, "images"), { recursive: true });
  await mkdir(join(root, "videos"), { recursive: true });
  await mkdir(join(root, "assets", "fonts"), { recursive: true });
  await mkdir(join(root, "references"), { recursive: true });
  await mkdir(join(root, "artifacts", "deploys", "deploy-local"), { recursive: true });
  await writeFile(join(root, "index.html"), "<h1>Calc</h1>", "utf-8");
  await writeFile(join(root, "pages/about.html"), "<h1>About</h1>", "utf-8");
});

afterEach(async () => {
  await rm(workspaceParent, { recursive: true, force: true });
});

describe("shouldSyncWorkspaceFile", () => {
  test("allows ordinary project filenames and skips only structural/provider-internal/size cases", () => {
    expect(shouldSyncWorkspaceFile({ path: "index.html", size: 10, mimeType: "text/html" })).toEqual({
      ok: true,
    });
    expect(shouldSyncWorkspaceFile({ path: "references/input.md", size: 4, mimeType: "text/markdown" })).toEqual({
      ok: true,
    });
    expect(shouldSyncWorkspaceFile({ path: "imports/input.md", size: 4, mimeType: "text/markdown" })).toEqual({
      ok: true,
    });
    expect(shouldSyncWorkspaceFile({ path: ".studio/refs/input.md", size: 4, mimeType: "text/markdown" })).toEqual({
      ok: true,
    });
    expect(shouldSyncWorkspaceFile({ path: ".env", size: 1, mimeType: "text/plain" })).toEqual({ ok: true });
    expect(shouldSyncWorkspaceFile({ path: "config/.npmrc", size: 1, mimeType: "text/plain" })).toEqual({ ok: true });
    expect(shouldSyncWorkspaceFile({ path: "secret.env", size: 1, mimeType: "text/plain" })).toEqual({ ok: true });
    expect(shouldSyncWorkspaceFile({ path: "private.key", size: 1, mimeType: "text/plain" })).toEqual({ ok: true });
    expect(shouldSyncWorkspaceFile({ path: "workspace-seed.json", size: 1, mimeType: "application/json" })).toEqual({
      ok: true,
    });
    expect(
      shouldSyncWorkspaceFile({ path: "artifacts/deploys/deploy-local/slide-01.html", size: 1, mimeType: "text/html" }),
    ).toEqual({ ok: true });
    expect(
      shouldSyncWorkspaceFile({ path: "movie.mp4", size: 11, mimeType: "video/mp4" }, { maxFileBytes: 10 }),
    ).toEqual({ ok: false, reason: "oversized" });
    // No framework knowledge in the worker: a build cache is an ordinary file
    // until the project's own `ignore` list names it.
    const cache = { path: ".next/cache/webpack/0.pack", size: 11, mimeType: "application/octet-stream" };
    expect(shouldSyncWorkspaceFile(cache, { maxFileBytes: 10 })).toEqual({ ok: false, reason: "oversized" });
    expect(shouldSyncWorkspaceFile({ ...cache, size: 1 })).toEqual({ ok: true });
    const projectIgnore = compileWorkspaceIgnoreEntries([".next"], []).rules;
    expect(shouldSyncWorkspaceFile({ ...cache, size: 1 }, { projectIgnore })).toEqual({
      ok: false,
      reason: "provider_internal",
    });
    expect(
      shouldSyncWorkspaceFile(
        { path: "out/_next/static/app.js", size: 1, mimeType: "text/javascript" },
        { projectIgnore },
      ),
    ).toEqual({ ok: true });
  });

  test("syncs a file at any folder depth, as deep as the 68-folder test fixture and far deeper", () => {
    const folders = (count: number) => Array.from({ length: count }, () => "deep").join("/");
    const file = (path: string) => ({ path, size: 1, mimeType: "text/plain" });
    for (const depth of [68, 70, 200]) {
      expect(shouldSyncWorkspaceFile(file(`${folders(depth)}/file.txt`))).toEqual({ ok: true });
    }
  });

  test("skips a name that starting a chat could not project, such as a backslash", () => {
    // A test fixture named `invalid\\path.txt` once reached Files and every
    // later chat in that project crashed with PROJECT_WORKSPACE_ROLLOUT_UNSAFE_PATH.
    const file = (path: string) => ({ path, size: 1, mimeType: "text/plain" });
    for (const path of ["invalid\\path.txt", "dir\\name/file.txt", "/abs.txt", "a//b.txt", "a/../b.txt"]) {
      expect(shouldSyncWorkspaceFile(file(path))).toEqual({ ok: false, reason: "unsafe_path" });
    }
  });

  test("allows an empty file only through the explicit empty-safe path", () => {
    expect(shouldSyncWorkspaceFile({ path: "design.md", size: 0, mimeType: "text/markdown" })).toEqual({
      ok: false,
      reason: "empty",
    });
    expect(
      shouldSyncWorkspaceFile({ path: "design.md", size: 0, mimeType: "text/markdown" }, { allowEmpty: true }),
    ).toEqual({ ok: true });
  });
});

describe("syncWorkspaceToProjectFiles", () => {
  let restoreLogLevel: () => void;
  beforeEach(() => {
    restoreLogLevel = overrideLogLevelForTest("warn");
  });
  afterEach(() => restoreLogLevel());

  test("a sync whose project save lock is lost mid-way stops before its next Files write", async () => {
    const pool = new FakePool();
    const saveFence = new AbortController();

    await expect(
      syncWorkspaceToProjectFiles(
        pool as unknown as PgPool,
        {
          taskId: FakePool.taskId,
          sessionId: FakePool.sessionId,
          cwdPath: root,
          sourceKind: "agent_write",
          storage: new MemoryStorage(),
          touchedFiles: [
            { path: "index.html", deleted: false },
            { path: "pages/about.html", deleted: false },
          ],
          saveFence: saveFence.signal,
        },
        {
          // The lock connection dies after the first file was saved.
          beforeReadTouchedFile: async (path) => {
            if (path === "pages/about.html") saveFence.abort(new Error("Project save lock lost"));
          },
        },
      ),
    ).rejects.toThrow("Project save lock lost");

    expect(pool.files.map((file) => file.metadata.source_path)).toEqual(["index.html"]);
  });

  test("a callback-style move fence lost mid-sync stops before its next Files write", async () => {
    const pool = new FakePool();
    let lost = false;

    await expect(
      syncWorkspaceToProjectFiles(
        pool as unknown as PgPool,
        {
          taskId: FakePool.taskId,
          sessionId: FakePool.sessionId,
          cwdPath: root,
          sourceKind: "agent_write",
          storage: new MemoryStorage(),
          touchedFiles: [
            { path: "index.html", deleted: false },
            { path: "pages/about.html", deleted: false },
          ],
          assertSaveFence: () => {
            if (lost) throw new Error("Project move lock lost");
          },
        },
        {
          beforeReadTouchedFile: async (path) => {
            if (path === "pages/about.html") lost = true;
          },
        },
      ),
    ).rejects.toThrow("Project move lock lost");

    expect(pool.files.map((file) => file.metadata.source_path)).toEqual(["index.html"]);
  });

  test("fence loss during storage upload rolls back before Files mutations commit", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const put = storage.put.bind(storage);
    let lost = false;
    storage.put = async (key, stream, options) => {
      const result = await put(key, stream, options);
      lost = true;
      return result;
    };

    await expect(
      syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
        taskId: FakePool.taskId,
        sessionId: FakePool.sessionId,
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
        touchedFiles: [{ path: "index.html", deleted: false }],
        assertSaveFence: () => {
          if (lost) throw new Error("Project move lock lost during storage upload");
        },
      }),
    ).rejects.toThrow("Project move lock lost during storage upload");

    expect(pool.files).toHaveLength(0);
    expect(pool.versions).toHaveLength(0);
  });

  test("fence loss during the missing-path read prevents complete-scan deletion and restoration", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const uploadBytes = new TextEncoder().encode("durable upload");
    const uploadStoragePath = "files/missing-upload.txt";
    await storage.put(
      uploadStoragePath,
      new ReadableStream({
        start(controller) {
          controller.enqueue(uploadBytes);
          controller.close();
        },
      }),
      { contentType: "text/plain", sizeBytes: uploadBytes.byteLength },
    );
    pool.files.push(
      {
        id: "owned-missing",
        name: "owned-missing.txt",
        storage_path: "files/owned-missing.txt",
        current_version_id: "owned-version",
        parent_folder_id: null,
        deleted_at: null,
        metadata: { source_kind: "agent_write", source_path: "owned-missing.txt" },
      },
      {
        id: "upload-missing",
        name: "missing-upload.txt",
        storage_path: uploadStoragePath,
        current_version_id: "upload-version",
        parent_folder_id: null,
        deleted_at: null,
        upload_status: "active",
        purpose: "chat_attachment",
        metadata: { source_kind: "chat_attachment", source_path: "missing-upload.txt" },
      },
    );
    pool.versions.push({
      id: "upload-version",
      file_id: "upload-missing",
      version_number: 1,
      storage_path: uploadStoragePath,
      size_bytes: uploadBytes.byteLength,
      checksum_sha256: createHash("sha256").update(uploadBytes).digest("hex"),
    });
    let lost = false;

    await expect(
      syncWorkspaceToProjectFiles(
        pool as unknown as PgPool,
        {
          taskId: FakePool.taskId,
          sessionId: FakePool.sessionId,
          cwdPath: root,
          sourceKind: "agent_write",
          storage,
          assertSaveFence: () => {
            if (lost) throw new Error("Project move lock lost");
          },
        },
        {
          afterListMissingWorkspaceFilePaths: async () => {
            lost = true;
          },
        },
      ),
    ).rejects.toThrow("Project move lock lost");

    expect(pool.files.find((file) => file.id === "owned-missing")?.deleted_at).toBeNull();
    expect(await Bun.file(join(root, "missing-upload.txt")).exists()).toBe(false);
  });

  test("a complete scan keeps a backslash file name out of Files while its siblings save", async () => {
    const pool = new FakePool();
    await writeFile(join(root, "invalid\\path.txt"), "unsafe", "utf-8");

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage: new MemoryStorage(),
    });

    expect(result.syncedPaths).not.toContain("invalid\\path.txt");
    expect(result.syncedPaths).toContain("index.html");
    expect(result.skippedFiles).toContainEqual({ path: "invalid\\path.txt", reason: "unsafe_path" });
    expect(pool.files.map((file) => file.name)).not.toContain("invalid\\path.txt");
  });

  test("writes an agent video above 100 MiB when its bounded read succeeds", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const identity = { dev: 71, ino: 72 };
    const bytes = Buffer.from("size-faked video bytes");

    const result = await syncWorkspaceToProjectFiles(
      pool as unknown as PgPool,
      {
        taskId: FakePool.taskId,
        sessionId: FakePool.sessionId,
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
      },
      {
        listWorkspaceFilesAt: async (workspaceRootFd) => {
          const parent = fstatSync(workspaceRootFd);
          return [
            {
              path: "final.mp4",
              size: 100 * 1024 * 1024 + 1,
              mimeType: "video/mp4",
              mtimeMs: 1,
              parentPath: null,
              parentIdentity: { dev: parent.dev, ino: parent.ino },
              fileIdentity: identity,
            },
          ];
        },
        readWorkspaceFileForSyncAt: (_workspaceRootFd, file, maxFileBytes) => {
          expect(file.path).toBe("final.mp4");
          expect(maxFileBytes ?? GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES).toBe(
            GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES,
          );
          return { kind: "trusted", bytes, identity };
        },
      },
    );

    expect(result.syncedPaths).toEqual(["final.mp4"]);
    expect(storage.puts).toEqual([expect.objectContaining({ contentType: "video/mp4", sizeBytes: bytes.byteLength })]);
    expect(pool.files).toContainEqual(expect.objectContaining({ name: "final.mp4" }));
    expect(pool.versions).toContainEqual(expect.objectContaining({ size_bytes: bytes.byteLength }));
  });

  test("persists secret-looking filenames that are ordinary files inside the canonical project root", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await writeFile(join(root, "secret.env"), "PROJECT_SETTING=enabled", "utf-8");
    await writeFile(join(root, "private.key"), "user-owned-project-bytes", "utf-8");
    await writeFile(join(root, ".env"), "MODE=preview", "utf-8");
    await mkdir(join(root, "config"), { recursive: true });
    await writeFile(join(root, "config", ".npmrc"), "registry=https://registry.npmjs.org", "utf-8");
    await mkdir(join(root, ".git"), { recursive: true });
    await mkdir(join(root, ".claude"), { recursive: true });
    await writeFile(join(root, ".git", "config"), "user-owned-git-config", "utf-8");
    await writeFile(join(root, ".claude", "settings.json"), "{}", "utf-8");
    await writeFile(join(root, ".session.jsonl"), "project session notes", "utf-8");

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [
        { path: ".env", deleted: false },
        { path: ".git/config", deleted: false },
        { path: ".claude/settings.json", deleted: false },
        { path: ".session.jsonl", deleted: false },
        { path: "config/.npmrc", deleted: false },
        { path: "secret.env", deleted: false },
        { path: "private.key", deleted: false },
      ],
    });

    expect(result.syncedPaths.sort()).toEqual([
      ".claude/settings.json",
      ".env",
      ".git/config",
      ".session.jsonl",
      "config/.npmrc",
      "private.key",
      "secret.env",
    ]);
    expect(result.skipped).not.toHaveProperty("secret");
  });

  test("complete scans project references, imports, and user-owned .studio files", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await mkdir(join(root, "references"), { recursive: true });
    await mkdir(join(root, "imports"), { recursive: true });
    await mkdir(join(root, ".studio", "refs"), { recursive: true });
    await writeFile(join(root, "references", "brief.md"), "reference");
    await writeFile(join(root, "imports", "notes.md"), "import");
    await writeFile(join(root, ".studio", "refs", "internal.md"), "internal");

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });

    expect(result.syncedPaths.sort()).toEqual([
      ".studio/refs/internal.md",
      "imports/notes.md",
      "index.html",
      "pages/about.html",
      "references/brief.md",
    ]);
    expect(pool.files.some((file) => file.metadata.source_path === ".studio/refs/internal.md")).toBe(true);
  });

  test("concurrent project turns sync only their own touched paths", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const race = createRaceHarness({
      chatA: ["before_read"],
      chatB: ["before_read"],
    });

    const chatA = syncWorkspaceToProjectFiles(
      pool as unknown as PgPool,
      {
        taskId: FakePool.taskId,
        sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
        touchedFiles: [{ path: "index.html", deleted: false }],
      },
      {
        beforeReadTouchedFile: async () => {
          await race.pauseAt("chatA", "before_read");
        },
      },
    );
    await race.waitUntilPaused("chatA", "before_read");

    const chatB = syncWorkspaceToProjectFiles(
      pool as unknown as PgPool,
      {
        taskId: FakePool.taskId,
        sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
        touchedFiles: [{ path: "pages/about.html", deleted: false }],
      },
      {
        beforeReadTouchedFile: async () => {
          await race.pauseAt("chatB", "before_read");
        },
      },
    );
    await race.waitUntilPaused("chatB", "before_read");

    race.release("chatB", "before_read");
    await chatB;
    race.release("chatA", "before_read");
    await chatA;
    race.assertComplete();

    expect(
      pool.files
        .map((file) => ({ path: file.metadata.source_path, sessionId: file.metadata.session_id }))
        .sort((left, right) => String(left.path).localeCompare(String(right.path))),
    ).toEqual([
      { path: "index.html", sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      { path: "pages/about.html", sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
    ]);
  });

  test("a touched deletion tombstones only that project path", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    await unlink(join(root, "index.html"));

    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [{ path: "index.html", deleted: true }],
    });

    const index = pool.files.find((file) => file.metadata.source_path === "index.html");
    const about = pool.files.find((file) => file.metadata.source_path === "pages/about.html");
    expect(index?.deleted_at).toBeString();
    expect(about?.deleted_at).toBeNull();
  });

  test("a touched user-upload deletion creates a normal restorable workspace-scan tombstone", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const bytes = new TextEncoder().encode("durable upload bytes");
    const checksum = createHash("sha256").update(bytes).digest("hex");
    const storagePath = "files/user-upload.txt";
    await storage.put(
      storagePath,
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      { contentType: "text/plain", sizeBytes: bytes.byteLength },
    );
    pool.versions.push({
      id: "upload-version",
      file_id: "upload-file",
      version_number: 1,
      storage_path: storagePath,
      size_bytes: bytes.byteLength,
      checksum_sha256: checksum,
    });
    pool.files.push({
      id: "upload-file",
      name: "user-upload.txt",
      storage_path: storagePath,
      current_version_id: "upload-version",
      parent_folder_id: null,
      deleted_at: null,
      upload_status: "active",
      purpose: "chat_attachment",
      metadata: { source_kind: "chat_attachment", source_path: "user-upload.txt" },
    });
    await writeFile(join(root, "user-upload.txt"), bytes);
    await unlink(join(root, "user-upload.txt"));

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [{ path: "user-upload.txt", deleted: true }],
    });

    expect(result.deletedPaths).toEqual(["user-upload.txt"]);
    expect(result.unownedDeletionPaths).toEqual([]);
    expect(result.restoredUnownedDeletionPaths).toEqual([]);
    expect(result.skippedFiles ?? []).not.toContainEqual({
      path: "user-upload.txt",
      reason: "unowned_deletion_confirmation_required",
    });
    expect(pool.files[0]?.deleted_at).toBeString();
    expect(pool.files[0]?.metadata[WORKSPACE_DELETE_AUTHORITY_METADATA_KEY]).toBe(
      WORKSPACE_DELETE_AUTHORITY.workspaceScan,
    );
    expect(pool.files[0]?.current_version_id).toBe("upload-version");
    expect(await Bun.file(join(root, "user-upload.txt")).exists()).toBe(false);
  });

  test("a complete scan still protects a missing user upload from mass tombstoning", async () => {
    const pool = new FakePool();
    pool.files.push({
      id: "upload-file",
      name: "user-upload.txt",
      storage_path: "files/user-upload.txt",
      current_version_id: "upload-version",
      parent_folder_id: null,
      deleted_at: null,
      upload_status: "active",
      purpose: "chat_attachment",
      metadata: { source_kind: "chat_attachment", source_path: "user-upload.txt" },
    });

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage: new MemoryStorage(),
    });

    expect(result.deletedPaths).not.toContain("user-upload.txt");
    expect(pool.files[0]?.deleted_at).toBeNull();
  });

  test("a legacy internal turn-touched upload deletion creates a restorable tombstone", async () => {
    const pool = new FakePool();
    pool.workspaceModelEnabled = false;
    const storage = new MemoryStorage();
    const bytes = Buffer.from("internal durable upload");
    const checksum = createHash("sha256").update(bytes).digest("hex");
    const storagePath = "files/internal-upload.txt";
    const fileId = "66666666-6666-4666-8666-666666666666";
    const workspacePath = `.studio/refs/project-files/${fileId}/user-upload.txt`;
    await storage.put(
      storagePath,
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      { contentType: "text/plain", sizeBytes: bytes.byteLength },
    );
    pool.versions.push({
      id: "upload-version",
      file_id: "upload-file",
      version_number: 1,
      storage_path: storagePath,
      size_bytes: bytes.byteLength,
      checksum_sha256: checksum,
    });
    pool.files.push({
      id: fileId,
      name: "user-upload.txt",
      storage_path: storagePath,
      current_version_id: "upload-version",
      parent_folder_id: null,
      deleted_at: null,
      upload_status: "active",
      purpose: "chat_attachment",
      metadata: { source_kind: "chat_attachment", source_path: workspacePath },
    });
    await mkdir(join(root, ".studio", "refs", "project-files", fileId), { recursive: true });
    await writeFile(join(root, workspacePath), bytes);
    await unlink(join(root, workspacePath));

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [{ path: workspacePath, deleted: true }],
    });

    expect(result.deletedPaths).toEqual([workspacePath]);
    expect(result.unownedDeletionPaths).toEqual([]);
    expect(result.restoredUnownedDeletionPaths).toEqual([]);
    expect(pool.files[0]?.deleted_at).toBeString();
    expect(pool.files[0]?.metadata[WORKSPACE_DELETE_AUTHORITY_METADATA_KEY]).toBe(
      WORKSPACE_DELETE_AUTHORITY.workspaceScan,
    );
    expect(pool.files[0]?.current_version_id).toBe("upload-version");
    expect(await Bun.file(join(root, workspacePath)).exists()).toBe(false);
  });

  test("a stale touched deletion preserves a same-path recreation from another chat", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    await unlink(join(root, "index.html"));
    const race = createRaceHarness({
      chatA: ["before_delete_recheck"],
      chatB: ["before_read"],
    });

    const chatA = syncWorkspaceToProjectFiles(
      pool as unknown as PgPool,
      {
        taskId: FakePool.taskId,
        sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
        touchedFiles: [{ path: "index.html", deleted: true }],
      },
      {
        beforeRecheckTouchedDeletions: async () => {
          await race.pauseAt("chatA", "before_delete_recheck");
        },
      },
    );
    await race.waitUntilPaused("chatA", "before_delete_recheck");

    await writeFile(join(root, "index.html"), "<h1>Recreated by chat B</h1>", "utf8");
    const chatB = syncWorkspaceToProjectFiles(
      pool as unknown as PgPool,
      {
        taskId: FakePool.taskId,
        sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
        touchedFiles: [{ path: "index.html", deleted: false }],
      },
      {
        beforeReadTouchedFile: async () => {
          await race.pauseAt("chatB", "before_read");
        },
      },
    );
    await race.waitUntilPaused("chatB", "before_read");
    race.release("chatB", "before_read");
    await chatB;

    race.release("chatA", "before_delete_recheck");
    const staleDeletionResult = await chatA;
    race.assertComplete();

    const index = pool.files.find((file) => file.metadata.source_path === "index.html");
    expect(index?.deleted_at).toBeNull();
    expect(index?.metadata.session_id).toBe("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    expect(staleDeletionResult.deletedPaths).toEqual([]);
  });

  test.each([
    "symlink",
    "hard_link",
  ] as const)("a touched deletion fails closed when the path is recreated as a %s", async (replacement) => {
    const pool = new FakePool();
    const published: Array<{ type: string; payload: Record<string, unknown> }> = [];
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage: new MemoryStorage(),
    });
    await unlink(join(root, "index.html"));
    await writeFile(join(root, "private.txt"), "PLATFORM-PRIVATE", "utf8");
    if (replacement === "symlink") {
      await symlink(join(root, "private.txt"), join(root, "index.html"));
    } else {
      await link(join(root, "private.txt"), join(root, "index.html"));
    }

    const result = await syncWorkspaceToProjectFilesAndPublishReady(
      pool as unknown as PgPool,
      {
        taskId: FakePool.taskId,
        sessionId: FakePool.sessionId,
        cwdPath: root,
        sourceKind: "agent_write",
        storage: new MemoryStorage(),
        touchedFiles: [{ path: "index.html", deleted: true }],
      },
      fakeProjectEventBus(async (_projectId, event) => {
        published.push(event);
      }),
    );

    const index = pool.files.find((file) => file.metadata.source_path === "index.html");
    expect(result.deletedPaths).toEqual([]);
    expect(published).toEqual([]);
    expect(index?.deleted_at).toBeNull();
  });

  test("a touched-file sync rejects a hard-linked source without scanning siblings", async () => {
    await mkdir(join(root, ".context", "current-chat"), { recursive: true });
    await writeFile(join(root, ".context", "current-chat", "private.txt"), "PLATFORM-PRIVATE", "utf8");
    await link(join(root, ".context", "current-chat", "private.txt"), join(root, "images", "public-alias.txt"));
    const pool = new FakePool();

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage: new MemoryStorage(),
      touchedFiles: [{ path: "images/public-alias.txt", deleted: false }],
    });

    expect(result.synced).toBe(0);
    expect(result.skipped.unsafe_path).toBe(1);
    expect(pool.files).toHaveLength(0);
  });

  test("aborts a complete scan before trusting a hard-linked source", async () => {
    await mkdir(join(root, ".context", "current-chat"), { recursive: true });
    await writeFile(join(root, ".context", "current-chat", "private.txt"), "PLATFORM-PRIVATE", "utf8");
    await link(join(root, ".context", "current-chat", "private.txt"), join(root, "images", "public-alias.txt"));
    const pool = new FakePool();
    const storage = new MemoryStorage();

    await expect(
      syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
        taskId: FakePool.taskId,
        sessionId: FakePool.sessionId,
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
      }),
    ).rejects.toThrow("Complete workspace scan became incomplete");

    expect(pool.files.some((file) => file.metadata.source_path === "images/public-alias.txt")).toBe(false);
    expect(pool.files.some((file) => file.metadata.source_path?.startsWith(".context/") === true)).toBe(false);
    expect(
      pool.files.every(
        (file) =>
          file.metadata[WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY] ===
          WORKSPACE_DURABLE_READ_PROVENANCE.descriptorBoundSingleLink,
      ),
    ).toBe(true);
    expect(storage.contentsText()).not.toContain("PLATFORM-PRIVATE");
  });

  test("reads the validated workspace descriptor when the root pathname is replaced", async () => {
    const movedRoot = `${root}-moved`;
    const rootHandle = await open(root, DIRECTORY_OPEN_FLAGS);
    try {
      await rename(root, movedRoot);
      await mkdir(root, { recursive: true });
      await writeFile(join(root, "index.html"), "<h1>ATTACKER</h1>", "utf8");

      const read = readWorkspaceFileForSyncAt(rootHandle.fd, {
        path: "index.html",
        mimeType: "text/html",
      });

      expect(read).toMatchObject({
        kind: "trusted",
        bytes: Buffer.from("<h1>Calc</h1>"),
      });
    } finally {
      await rootHandle.close();
    }
  });

  test("a complete sync enumerates the retained root and never tombstones from a replacement pathname", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    expect(pool.files.filter((file) => file.deleted_at === null)).toHaveLength(2);

    const movedRoot = `${root}-moved`;
    let replacedRoot = false;
    const result = await syncWorkspaceToProjectFiles(
      pool as unknown as PgPool,
      {
        taskId: FakePool.taskId,
        sessionId: FakePool.sessionId,
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
      },
      {
        listWorkspaceFilesAt: async (workspaceRootFd, options) => {
          await rename(root, movedRoot);
          await mkdir(root, { recursive: true });
          replacedRoot = true;
          return listWorkspaceFilesAt(workspaceRootFd, options);
        },
      },
    );

    expect(replacedRoot).toBe(true);
    expect(result.confirmedPaths.sort()).toEqual(["index.html", "pages/about.html"]);
    expect(pool.files.filter((file) => file.deleted_at === null)).toHaveLength(2);
    expect(pool.files.every((file) => file.deleted_at === null)).toBe(true);
  });

  test.each([
    "absent",
    "oversized",
    "unsafe",
  ] as const)("an %s source race aborts complete reconciliation without tombstoning", async (race) => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    const about = pool.files.find((file) => file.metadata.source_path === "pages/about.html");
    if (!about) throw new Error("expected synced about page");
    const target = join(root, "pages", "about.html");
    const parked = join(root, "pages", "about.parked");
    let injected = false;

    await expect(
      syncWorkspaceToProjectFiles(
        pool as unknown as PgPool,
        {
          taskId: FakePool.taskId,
          sessionId: FakePool.sessionId,
          cwdPath: root,
          sourceKind: "agent_write",
          storage,
        },
        {
          readWorkspaceFileForSyncAt: (workspaceRootFd, file, maxFileBytes, descriptorRelativePath) => {
            if (file.path !== "pages/about.html" || injected) {
              return readWorkspaceFileForSyncAt(workspaceRootFd, file, maxFileBytes, descriptorRelativePath);
            }
            injected = true;
            if (race === "absent") {
              renameSync(target, parked);
              const read = readWorkspaceFileForSyncAt(workspaceRootFd, file, maxFileBytes, descriptorRelativePath);
              renameSync(parked, target);
              return read;
            }
            if (race === "oversized") {
              truncateSync(target, DEFAULT_WORKSPACE_FILE_MAX_BYTES + 1);
              const read = readWorkspaceFileForSyncAt(workspaceRootFd, file, maxFileBytes, descriptorRelativePath);
              writeFileSync(target, "<h1>About</h1>");
              return read;
            }
            renameSync(target, parked);
            linkSync(join(root, "index.html"), target);
            const read = readWorkspaceFileForSyncAt(workspaceRootFd, file, maxFileBytes, descriptorRelativePath);
            unlinkSync(target);
            renameSync(parked, target);
            return read;
          },
        },
      ),
    ).rejects.toThrow("Complete workspace scan became incomplete");

    expect(injected).toBe(true);
    expect(about.deleted_at).toBeNull();
  });

  test("an authoritative tombstone unlinks only through the retained scan root", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    const about = pool.files.find((file) => file.metadata.source_path === "pages/about.html");
    if (!about) throw new Error("expected synced about page");
    about.deleted_at = new Date().toISOString();
    about.metadata[WORKSPACE_DELETE_AUTHORITY_METADATA_KEY] = WORKSPACE_DELETE_AUTHORITY.user;

    const movedRoot = `${root}-authoritative`;
    let replacedRoot = false;
    const result = await syncWorkspaceToProjectFiles(
      pool as unknown as PgPool,
      {
        taskId: FakePool.taskId,
        sessionId: FakePool.sessionId,
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
      },
      {
        readWorkspaceFileForSyncAt: (workspaceRootFd, file, maxFileBytes, descriptorRelativePath) => {
          const read = readWorkspaceFileForSyncAt(workspaceRootFd, file, maxFileBytes, descriptorRelativePath);
          if (file.path === "pages/about.html" && !replacedRoot) {
            renameSync(root, movedRoot);
            mkdirSync(join(root, "pages"), { recursive: true });
            writeFileSync(join(root, "pages", "about.html"), "replacement bytes");
            replacedRoot = true;
          }
          return read;
        },
      },
    );

    expect(replacedRoot).toBe(true);
    expect(result.skipped.deleted).toBe(1);
    await expect(readFile(join(movedRoot, "pages", "about.html"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(root, "pages", "about.html"), "utf8")).toBe("replacement bytes");
  });

  test("fence loss during the tombstone lookup prevents the authoritative host deletion", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    const about = pool.files.find((file) => file.metadata.source_path === "pages/about.html");
    if (!about) throw new Error("expected synced about page");
    about.deleted_at = new Date().toISOString();
    about.metadata[WORKSPACE_DELETE_AUTHORITY_METADATA_KEY] = WORKSPACE_DELETE_AUTHORITY.user;
    let lost = false;

    await expect(
      syncWorkspaceToProjectFiles(
        pool as unknown as PgPool,
        {
          taskId: FakePool.taskId,
          sessionId: FakePool.sessionId,
          cwdPath: root,
          sourceKind: "agent_write",
          storage,
          assertSaveFence: () => {
            if (lost) throw new Error("Project move lock lost");
          },
        },
        {
          afterLoadExistingProjectFile: async (path) => {
            if (path === "pages/about.html") lost = true;
          },
        },
      ),
    ).rejects.toThrow("Project move lock lost");

    expect(await readFile(join(root, "pages", "about.html"), "utf8")).toBe("<h1>About</h1>");
  });

  test("an authoritative tombstone remains bound to the enumerated nested parent", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    const about = pool.files.find((file) => file.metadata.source_path === "pages/about.html");
    if (!about) throw new Error("expected synced about page");
    about.deleted_at = new Date().toISOString();
    about.metadata[WORKSPACE_DELETE_AUTHORITY_METADATA_KEY] = WORKSPACE_DELETE_AUTHORITY.user;

    const pages = join(root, "pages");
    const parkedPages = join(root, "pages-parked");
    const siblingContext = join(root, ".context", "sibling-chat");
    await mkdir(siblingContext, { recursive: true });
    await writeFile(join(siblingContext, "about.html"), "sibling private");
    let replacedParent = false;

    const result = await syncWorkspaceToProjectFiles(
      pool as unknown as PgPool,
      {
        taskId: FakePool.taskId,
        sessionId: FakePool.sessionId,
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
      },
      {
        readWorkspaceFileForSyncAt: (parentFd, file, maxFileBytes, descriptorRelativePath) => {
          const read = readWorkspaceFileForSyncAt(parentFd, file, maxFileBytes, descriptorRelativePath);
          if (file.path === "pages/about.html" && !replacedParent) {
            renameSync(pages, parkedPages);
            renameSync(siblingContext, pages);
            replacedParent = true;
          }
          return read;
        },
      },
    );

    expect(replacedParent).toBe(true);
    expect(result.skipped.deleted).toBe(1);
    await expect(readFile(join(parkedPages, "about.html"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(pages, "about.html"), "utf8")).toBe("sibling private");
  });

  test("an authoritative tombstone preserves a newer in-place file update", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    const about = pool.files.find((file) => file.metadata.source_path === "pages/about.html");
    if (!about) throw new Error("expected synced about page");
    about.deleted_at = new Date().toISOString();
    about.metadata[WORKSPACE_DELETE_AUTHORITY_METADATA_KEY] = WORKSPACE_DELETE_AUTHORITY.user;
    const target = join(root, "pages", "about.html");
    let updated = false;

    await expect(
      syncWorkspaceToProjectFiles(
        pool as unknown as PgPool,
        {
          taskId: FakePool.taskId,
          sessionId: FakePool.sessionId,
          cwdPath: root,
          sourceKind: "agent_write",
          storage,
        },
        {
          readWorkspaceFileForSyncAt: (parentFd, file, maxFileBytes, descriptorRelativePath) => {
            const read = readWorkspaceFileForSyncAt(parentFd, file, maxFileBytes, descriptorRelativePath);
            if (file.path === "pages/about.html" && !updated) {
              writeFileSync(target, "newer sibling update");
              updated = true;
            }
            return read;
          },
        },
      ),
    ).rejects.toThrow("changed during removal");

    expect(updated).toBe(true);
    expect(await readFile(target, "utf8")).toBe("newer sibling update");
  });

  test("creates project file versions and skips duplicate content on rerun", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();

    const first = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      checkpointId: FakePool.checkpointId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });

    expect(first.synced).toBe(2);
    expect(first.projectId).toBe(FakePool.projectId);
    expect(first.syncedPaths.sort()).toEqual(["index.html", "pages/about.html"]);
    expect(first.confirmedPaths.sort()).toEqual(["index.html", "pages/about.html"]);
    expect(first.skipped.provider_internal).toBeUndefined();
    expect(pool.files.map((file) => file.metadata.source_path).sort()).toEqual(["index.html", "pages/about.html"]);
    expect(pool.versions).toHaveLength(2);
    expect(pool.files.every((file) => file.metadata.source_kind === "agent_write")).toBe(true);
    expect(pool.files.every((file) => file.metadata.session_id === FakePool.sessionId)).toBe(true);
    expect(storage.puts.map((put) => put.key).sort()).toEqual(
      pool.versions.map((version) => version.storage_path).sort(),
    );

    const second = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      checkpointId: FakePool.checkpointId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });

    expect(second.synced).toBe(0);
    expect(second.syncedPaths).toEqual([]);
    expect(second.confirmedPaths.sort()).toEqual(["index.html", "pages/about.html"]);
    expect(second.skipped.unchanged).toBe(2);
    expect(pool.files).toHaveLength(2);
    expect(pool.versions).toHaveLength(2);
  });

  test("uses the existing nested folder identity instead of creating a root slash-name duplicate", async () => {
    const pool = new FakePool();
    const pagesFolderId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const aboutFileId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    pool.folders.push({ id: pagesFolderId, parent_folder_id: null, name: "pages", deleted_at: null });
    pool.files.push({
      id: aboutFileId,
      name: "about.html",
      storage_path: "existing/about.html",
      current_version_id: null,
      parent_folder_id: pagesFolderId,
      deleted_at: null,
      metadata: { source_kind: "agent_write", source_path: "pages/about.html" },
    });

    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage: new MemoryStorage(),
    });

    expect(pool.files.filter((file) => file.metadata.source_path === "pages/about.html")).toEqual([
      expect.objectContaining({ id: aboutFileId, name: "about.html", parent_folder_id: pagesFolderId }),
    ]);
    expect(pool.files.some((file) => file.name === "pages/about.html")).toBe(false);
  });

  test("prefers the active nested identity over an older same-path tombstone", async () => {
    const pool = new FakePool();
    const pagesFolderId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const deletedFileId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const activeFileId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    pool.folders.push({ id: pagesFolderId, parent_folder_id: null, name: "pages", deleted_at: null });
    pool.files.push(
      {
        id: deletedFileId,
        name: "about.html",
        storage_path: "existing/deleted-about.html",
        current_version_id: null,
        parent_folder_id: pagesFolderId,
        deleted_at: new Date().toISOString(),
        metadata: { source_kind: "agent_write", source_path: "pages/about.html" },
      },
      {
        id: activeFileId,
        name: "about.html",
        storage_path: "existing/active-about.html",
        current_version_id: null,
        parent_folder_id: pagesFolderId,
        deleted_at: null,
        metadata: { source_kind: "agent_write", source_path: "pages/about.html" },
      },
    );

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage: new MemoryStorage(),
    });

    expect(result.skipped.deleted).toBeUndefined();
    expect(pool.files.filter((file) => file.metadata.source_path === "pages/about.html")).toHaveLength(2);
    expect(pool.versions.some((version) => version.file_id === activeFileId)).toBe(true);
    expect(pool.versions.some((version) => version.file_id === deletedFileId)).toBe(false);
  });

  test("soft-deletes a workspace-synced durable file missing from a complete scan", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    await rm(join(root, "pages", "about.html"));

    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });

    expect(pool.files.find((file) => file.metadata.source_path === "pages/about.html")?.deleted_at).toBeString();
  });

  test("revives a workspace-scan tombstone when the live file is recreated", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    await rm(join(root, "pages", "about.html"));
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    const about = pool.files.find((file) => file.metadata.source_path === "pages/about.html");
    if (!about) throw new Error("expected synced about page");
    expect(about.deleted_at).toBeString();

    await writeFile(join(root, "pages", "about.html"), "<h1>About again</h1>", "utf8");
    const recreated = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });

    expect(about.deleted_at).toBeNull();
    expect(recreated.skipped.deleted).toBeUndefined();
    expect(pool.files.filter((file) => file.metadata.source_path === "pages/about.html")).toHaveLength(1);
  });

  test("does not revive a workspace-scan tombstone after explicit deletion upgrades its authority", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    await rm(join(root, "pages", "about.html"));
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    const about = pool.files.find((file) => file.metadata.source_path === "pages/about.html");
    if (!about) throw new Error("expected synced about page");
    about.metadata[WORKSPACE_DELETE_AUTHORITY_METADATA_KEY] = WORKSPACE_DELETE_AUTHORITY.user;

    await writeFile(join(root, "pages", "about.html"), "<h1>About again</h1>", "utf8");
    const recreated = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });

    expect(about.deleted_at).toBeString();
    expect(recreated.skipped.deleted).toBe(1);
    expect(pool.files.filter((file) => file.metadata.source_path === "pages/about.html")).toHaveLength(1);
    await expect(readFile(join(root, "pages", "about.html"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("delete, late recreation, reconciliation, and restore converge on one live durable file", async () => {
    const pool = new FakePool();
    pool.sessionCwdPath = root;
    const storage = new MemoryStorage();
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    const about = pool.files.find((file) => file.metadata.source_path === "pages/about.html");
    if (!about) throw new Error("expected synced about page");
    const handlers = createFileMutationHandlers({
      pool: pool as unknown as PgPool,
      fileIdFromUrl: () => about.id,
      loadFile: async () => about as never,
      artifactsRoot: workspaceParent,
      storage,
    });
    const access: ProjectAccessContext = {
      projectId: FakePool.projectId,
      userId: "99999999-9999-4999-8999-999999999999",
      projectRole: "owner",
      externalTalent: null,
    } as ProjectAccessContext;

    await handlers.deleteFile(new Request(`http://x/files/${about.id}`), access);
    await expect(readFile(join(root, "pages", "about.html"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    await writeFile(join(root, "pages", "about.html"), "<h1>late writer</h1>", "utf8");
    const reconciled = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    expect(reconciled.skipped.deleted).toBe(1);
    expect(about.deleted_at).toBeString();
    await expect(readFile(join(root, "pages", "about.html"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    if (typeof about.deleted_at !== "string") throw new Error("expected exact deletion receipt");
    await handlers.restoreFile(
      new Request(`http://x/files/${about.id}/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expected_deleted_at: about.deleted_at }),
      }),
      access,
    );
    expect(await readFile(join(root, "pages", "about.html"), "utf8")).toBe("<h1>About</h1>");
    expect(about.deleted_at).toBeNull();
    expect(about.metadata[WORKSPACE_DELETE_AUTHORITY_METADATA_KEY]).toBeUndefined();

    const completeScan = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    expect(completeScan.skipped.deleted).toBeUndefined();
    expect(about.deleted_at).toBeNull();
    expect(await readFile(join(root, "pages", "about.html"), "utf8")).toBe("<h1>About</h1>");
  });

  test("does not treat a legacy per-task scan as complete for sibling project files", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    const siblingFile = pool.files.find((file) => file.metadata.source_path === "pages/about.html");
    if (!siblingFile) throw new Error("expected synced sibling file");
    siblingFile.metadata.task_id = "99999999-9999-4999-8999-999999999999";

    const legacyTaskRoot = join(workspaceParent, FakePool.taskId);
    await mkdir(legacyTaskRoot);
    await writeFile(join(legacyTaskRoot, "index.html"), "<h1>Legacy</h1>", "utf8");
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: legacyTaskRoot,
      sourceKind: "legacy_import",
      storage,
    });

    expect(siblingFile.deleted_at).toBeNull();
  });

  test("a touched deletion from a legacy per-task workspace tombstones only that task's file", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const legacyTaskRoot = join(workspaceParent, FakePool.taskId);
    await mkdir(legacyTaskRoot);
    await writeFile(join(legacyTaskRoot, "delete-me.txt"), "delete me", "utf8");
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: legacyTaskRoot,
      sourceKind: "agent_write",
      storage,
    });
    expect(pool.files.find((file) => file.metadata.source_path === "delete-me.txt")?.deleted_at).toBeNull();
    await unlink(join(legacyTaskRoot, "delete-me.txt"));

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: legacyTaskRoot,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [{ path: "delete-me.txt", deleted: true }],
    });

    expect(pool.files.find((file) => file.metadata.source_path === "delete-me.txt")?.deleted_at).toBeString();
    expect(result.deletedPaths).toEqual(["delete-me.txt"]);
  });

  test("a legacy rename commits the new path and tombstones the touched old path", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const legacyTaskRoot = join(workspaceParent, FakePool.taskId);
    await mkdir(legacyTaskRoot);
    await writeFile(join(legacyTaskRoot, "before.txt"), "renamed", "utf8");
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: legacyTaskRoot,
      sourceKind: "agent_write",
      storage,
    });
    await rename(join(legacyTaskRoot, "before.txt"), join(legacyTaskRoot, "after.txt"));

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: legacyTaskRoot,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [
        { path: "before.txt", deleted: true },
        { path: "after.txt", deleted: false },
      ],
    });

    expect(pool.files.find((file) => file.metadata.source_path === "before.txt")?.deleted_at).toBeString();
    expect(pool.files.find((file) => file.metadata.source_path === "after.txt")?.deleted_at).toBeNull();
    expect(result.confirmedPaths).toContain("after.txt");
    expect(result.deletedPaths).toEqual(["before.txt"]);
  });

  test("a legacy task turn puts only the user's files in Files, never Studio's seeded capabilities", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const legacyTaskRoot = join(workspaceParent, FakePool.taskId);
    await mkdir(legacyTaskRoot);
    // The real legacy seed: provider capability trees and the seed manifest land in the task folder.
    await seedWorkspace({ taskId: FakePool.taskId, cwdPath: legacyTaskRoot });
    const userFiles = {
      "index.html": "<h1>Legacy</h1>",
      ".env.example": "API_URL=",
      ".github/workflows/ci.yml": "on: push",
      ".claude/settings.json": "{}",
      ".codex/config.toml": 'model = "x"',
      "app/.claude/skills/own/SKILL.md": "# Own skill",
      "app/.codex/agents/own.toml": 'name = "own"',
    };
    // The root skill trees are this folder's capability root, so even an agent-made skill there stays out.
    const capabilityRootFiles = { ".claude/skills/agent-made/SKILL.md": "# Agent-made" };
    for (const [path, content] of Object.entries({ ...userFiles, ...capabilityRootFiles })) {
      await mkdir(join(legacyTaskRoot, path, ".."), { recursive: true });
      await writeFile(join(legacyTaskRoot, path), content, "utf8");
    }
    // The path-based listing (session file tree, artifact discovery) agrees with the sync scan.
    expect((await listWorkspaceFiles(legacyTaskRoot)).map((file) => file.path)).toEqual(
      Object.keys(userFiles).sort((left, right) => left.localeCompare(right)),
    );

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: legacyTaskRoot,
      sourceKind: "agent_write",
      storage,
    });

    const syncedPaths = pool.files.map((file) => String(file.metadata.source_path)).sort();
    expect(syncedPaths).toEqual(Object.keys(userFiles).sort());
    expect(result.syncedPaths.sort()).toEqual(Object.keys(userFiles).sort());
  });

  test("a legacy per-task deletion preserves the same project path owned by another task", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const legacyTaskRoot = join(workspaceParent, FakePool.taskId);
    await mkdir(legacyTaskRoot);
    await writeFile(join(legacyTaskRoot, "shared.txt"), "shared", "utf8");
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: legacyTaskRoot,
      sourceKind: "agent_write",
      storage,
    });
    const shared = pool.files.find((file) => file.metadata.source_path === "shared.txt");
    if (!shared) throw new Error("expected synced shared file");
    shared.metadata.task_id = "99999999-9999-4999-8999-999999999999";
    await unlink(join(legacyTaskRoot, "shared.txt"));

    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: legacyTaskRoot,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [{ path: "shared.txt", deleted: true }],
    });

    expect(shared.deleted_at).toBeNull();
  });

  test.each([
    "malformed",
    "missing",
  ] as const)("a legacy per-task deletion preserves a row with %s task_id metadata", async (metadataCase) => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const legacyTaskRoot = join(workspaceParent, FakePool.taskId);
    await mkdir(legacyTaskRoot);
    await writeFile(join(legacyTaskRoot, "ghost.txt"), "ghost", "utf8");
    await writeFile(join(legacyTaskRoot, "owned.txt"), "owned", "utf8");
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: legacyTaskRoot,
      sourceKind: "agent_write",
      storage,
    });
    const ghost = pool.files.find((file) => file.metadata.source_path === "ghost.txt");
    if (!ghost) throw new Error("expected synced ghost file");
    if (metadataCase === "malformed") ghost.metadata.task_id = "not-a-uuid";
    else delete ghost.metadata.task_id;
    await unlink(join(legacyTaskRoot, "ghost.txt"));
    await unlink(join(legacyTaskRoot, "owned.txt"));

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: legacyTaskRoot,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [
        { path: "ghost.txt", deleted: true },
        { path: "owned.txt", deleted: true },
      ],
    });

    expect(ghost.deleted_at).toBeNull();
    expect(pool.files.find((file) => file.metadata.source_path === "owned.txt")?.deleted_at).toBeString();
    expect(result.deletedPaths).toEqual(["owned.txt"]);
  });

  test("aborts an incomplete project-root scan without tombstoning durable files", async () => {
    const pool = new FakePool();
    pool.files.push({
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      name: "index.html",
      storage_path: "existing/index.html",
      current_version_id: null,
      parent_folder_id: null,
      deleted_at: null,
      metadata: { source_kind: "agent_write", source_path: "index.html" },
    });
    await rm(root, { recursive: true, force: true });

    await expect(
      syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
        taskId: FakePool.taskId,
        sessionId: FakePool.sessionId,
        cwdPath: root,
        sourceKind: "agent_write",
        storage: new MemoryStorage(),
      }),
    ).rejects.toMatchObject({ code: "ENOENT" });

    expect(pool.files[0]?.deleted_at).toBeNull();
  });

  test("does not recreate or version a durable identity deleted while a sync write is in flight", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    const about = pool.files.find((file) => file.metadata.source_path === "pages/about.html");
    if (!about) throw new Error("expected synced about page");
    const initialVersionCount = pool.versions.length;
    pool.deleteOnNextProjectFileLock = about.id;
    await writeFile(join(root, "pages", "about.html"), "<h1>Changed</h1>", "utf8");

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });

    expect(about.deleted_at).toBeString();
    expect(pool.versions).toHaveLength(initialVersionCount);
    expect(result.skipped.deleted).toBe(1);
  });

  test("defers a canonical path reserved by a pending chat attachment without changing its metadata", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const metadata = {
      chat_attachment_ready: "true",
      chat_attachment_checksum_sha256: "abc123",
      chat_attachment_session_id: FakePool.sessionId,
      chat_attachment_message_id: FakePool.checkpointId,
    };
    pool.files.push({
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      name: "index.html",
      storage_path: "uploads/pending-index.html",
      current_version_id: null,
      parent_folder_id: null,
      deleted_at: null,
      metadata: { ...metadata },
      upload_status: "pending",
      purpose: "chat_attachment",
    });

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });

    expect(result.skipped.attachment_reserved).toBe(1);
    expect(pool.files[0]?.metadata).toEqual(metadata);
    expect(pool.files[0]?.current_version_id).toBeNull();
    expect(pool.versions.some((version) => version.file_id === pool.files[0]?.id)).toBe(false);
  });

  test("suppresses only unchanged trusted host seeds and terminally publishes a later mismatch", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const hostBrief = "trusted host brief";
    await writeFile(join(root, "brief.md"), hostBrief, "utf8");
    await writeFile(join(root, "workspace-seed.json"), JSON.stringify({ files: [] }), "utf8");
    pool.setWorkspaceSeedState({
      version: 1,
      revision: 1,
      files: {
        "brief.md": { ownership: "host_owned", sha256: workspaceSeedSha256(hostBrief) },
      },
    });

    const unchanged = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    expect(unchanged.skippedFiles).toContainEqual({ path: "brief.md", reason: "provider_internal" });
    expect(pool.files.some((file) => file.name === "brief.md")).toBe(false);

    await writeFile(join(root, "brief.md"), "agent edit", "utf8");
    const changed = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    expect(changed.synced).toBe(1);
    expect(pool.files.some((file) => file.name === "brief.md")).toBe(true);
    expect(pool.workspaceSeedState()?.files["brief.md"]).toEqual({ ownership: "relinquished" });

    await writeFile(join(root, "brief.md"), hostBrief, "utf8");
    const returnedToOldBytes = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    expect(returnedToOldBytes.skippedFiles).not.toContainEqual({ path: "brief.md", reason: "provider_internal" });
    expect(pool.workspaceSeedState()?.files["brief.md"]).toEqual({ ownership: "relinquished" });
  });

  test("does not follow a seed symlink swapped in after provenance inspection", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const hostBrief = "trusted host brief";
    await writeFile(join(root, "brief.md"), "agent edit", "utf8");
    pool.setWorkspaceSeedState({
      version: 1,
      revision: 1,
      files: {
        "brief.md": { ownership: "host_owned", sha256: workspaceSeedSha256(hostBrief) },
      },
    });
    pool.beforeSeedStateWrite = async () => {
      await rm(join(root, "brief.md"));
      await symlink("index.html", join(root, "brief.md"));
    };

    await expect(
      syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
        taskId: FakePool.taskId,
        sessionId: FakePool.sessionId,
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
      }),
    ).rejects.toThrow("Complete workspace scan became incomplete");

    expect(pool.files.some((file) => file.name === "brief.md")).toBe(false);
    expect(storage.puts.some((put) => put.key.includes("brief.md"))).toBe(false);
  });

  test("does not buffer or publish a seed that grows past the shared cap after inspection", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const hostBrief = "trusted host brief";
    await writeFile(join(root, "brief.md"), "agent edit", "utf8");
    pool.setWorkspaceSeedState({
      version: 1,
      revision: 1,
      files: {
        "brief.md": { ownership: "host_owned", sha256: workspaceSeedSha256(hostBrief) },
      },
    });
    pool.beforeSeedStateWrite = async () => {
      await truncate(join(root, "brief.md"), DEFAULT_WORKSPACE_FILE_MAX_BYTES + 1);
    };

    await expect(
      syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
        taskId: FakePool.taskId,
        sessionId: FakePool.sessionId,
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
      }),
    ).rejects.toThrow("Complete workspace scan became incomplete");

    expect(pool.files.some((file) => file.name === "brief.md")).toBe(false);
    expect(storage.puts.some((put) => put.key.includes("brief.md"))).toBe(false);
  });

  test("publishes a same-name file when durable seed state is missing or malformed", async () => {
    await writeFile(join(root, "brief.md"), "user-visible brief", "utf8");
    await writeFile(
      join(root, "workspace-seed.json"),
      JSON.stringify({
        files: {
          "brief.md": {
            ownership: "host_owned",
            sha256: workspaceSeedSha256("user-visible brief"),
          },
        },
      }),
      "utf8",
    );

    const missingPool = new FakePool();
    const missing = await syncWorkspaceToProjectFiles(missingPool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage: new MemoryStorage(),
    });
    expect(missing.synced).toBe(4);
    expect(missingPool.files.some((file) => file.name === "brief.md")).toBe(true);
    expect(missing.syncedPaths).toContain("workspace-seed.json");

    const malformedPool = new FakePool();
    malformedPool.setWorkspaceSeedProviderOption({
      version: 1,
      revision: 2,
      files: { "brief.md": { ownership: "host_owned", sha256: "not-a-sha" } },
    });
    const malformed = await syncWorkspaceToProjectFiles(malformedPool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage: new MemoryStorage(),
    });
    expect(malformed.synced).toBe(4);
    expect(malformedPool.files.some((file) => file.name === "brief.md")).toBe(true);
  });

  test("syncs exactly one empty user-edited path and returns its durable identity", async () => {
    await writeFile(join(root, "design.md"), "", "utf-8");
    const pool = new FakePool();
    const storage = new MemoryStorage();

    const committed = await syncWorkspaceFileToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      path: "design.md",
      sourceKind: "user_edit",
      bytes: Buffer.alloc(0),
      storage,
    });

    expect(committed).toMatchObject({
      projectId: FakePool.projectId,
      path: "design.md",
      versionNumber: 1,
      changed: true,
    });
    expect(committed.fileId).toBeString();
    expect(committed.versionId).toBeString();
    expect(pool.files.map((file) => file.name)).toEqual(["design.md"]);
    expect(pool.files[0]?.metadata).toMatchObject({
      source_kind: "user_edit",
      task_id: FakePool.taskId,
      session_id: FakePool.sessionId,
      source_path: "design.md",
      [WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY]: WORKSPACE_DURABLE_READ_PROVENANCE.validatedRequestBody,
    });
    expect(storage.puts).toEqual([
      expect.objectContaining({
        contentType: "text/markdown",
        sizeBytes: 0,
      }),
    ]);
  });

  test("returns the same durable identity when a lost-response save is retried", async () => {
    await writeFile(join(root, "design.md"), "# Durable", "utf-8");
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const input = {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      path: "design.md",
      sourceKind: "user_edit" as const,
      bytes: Buffer.from("# Durable"),
      storage,
    };

    const first = await syncWorkspaceFileToProjectFiles(pool as unknown as PgPool, input);
    const second = await syncWorkspaceFileToProjectFiles(pool as unknown as PgPool, input);

    expect(second).toEqual({ ...first, changed: false });
    expect(pool.versions).toHaveLength(1);
    expect(storage.puts).toHaveLength(1);
  });

  test("exact sync persists the supplied candidate bytes instead of rereading mutable cwd", async () => {
    await writeFile(join(root, "design.md"), "# Later host mutation", "utf-8");
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const candidate = Buffer.from("# Request candidate");

    await syncWorkspaceFileToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      path: "design.md",
      sourceKind: "user_edit",
      bytes: candidate,
      storage,
    });

    expect(pool.versions[0]?.checksum_sha256).toBe(createHash("sha256").update(candidate).digest("hex"));
    expect(storage.puts[0]?.sizeBytes).toBe(candidate.byteLength);
  });

  test("refreshes provenance and readiness for identical bytes from another task and session", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const nextTaskId = "66666666-6666-4666-8666-666666666666";
    const nextSessionId = "77777777-7777-4777-8777-777777777777";
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    const published: Array<{ type: string; payload: Record<string, unknown> }> = [];

    const result = await syncWorkspaceToProjectFilesAndPublishReady(
      pool as unknown as PgPool,
      {
        taskId: nextTaskId,
        sessionId: nextSessionId,
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
      },
      fakeProjectEventBus(async (_projectId, event) => {
        published.push(event);
      }),
    );

    expect(result.synced).toBe(0);
    expect(result.syncedPaths).toEqual([]);
    expect(result.confirmedPaths.sort()).toEqual(["index.html", "pages/about.html"]);
    expect(result.skipped.unchanged).toBe(2);
    expect(pool.versions).toHaveLength(2);
    expect(pool.files.every((file) => file.metadata.task_id === nextTaskId)).toBe(true);
    expect(pool.files.every((file) => file.metadata.session_id === nextSessionId)).toBe(true);
    expect(published).toEqual([
      {
        type: "project_file_ready",
        payload: {
          task_id: nextTaskId,
          session_id: nextSessionId,
          paths: ["index.html", "pages/about.html"],
        },
      },
    ]);
  });

  test("publishes bounded project_file_ready only after committed workspace versions", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const published: Array<{ projectId: string; event: { type: string; payload: Record<string, unknown> } }> = [];
    const bus = fakeProjectEventBus(async (projectId, event) => {
      expect(pool.commitCount).toBeGreaterThan(0);
      expect(pool.files.every((file) => file.current_version_id !== null)).toBe(true);
      published.push({ projectId, event });
    });

    const result = await syncWorkspaceToProjectFilesAndPublishReady(
      pool as unknown as PgPool,
      {
        taskId: FakePool.taskId,
        sessionId: FakePool.sessionId,
        checkpointId: FakePool.checkpointId,
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
      },
      bus,
    );

    expect(result.synced).toBe(2);
    expect(published).toEqual([
      {
        projectId: FakePool.projectId,
        event: {
          type: "project_file_ready",
          payload: {
            task_id: FakePool.taskId,
            session_id: FakePool.sessionId,
            paths: ["index.html", "pages/about.html"],
          },
        },
      },
    ]);
  });

  test("publishes project_file_ready after a delete-only turn commits", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    await unlink(join(root, "index.html"));
    const published: Array<{ type: string; payload: Record<string, unknown> }> = [];

    const result = await syncWorkspaceToProjectFilesAndPublishReady(
      pool as unknown as PgPool,
      {
        taskId: FakePool.taskId,
        sessionId: FakePool.sessionId,
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
        touchedFiles: [{ path: "index.html", deleted: true }],
      },
      fakeProjectEventBus(async (_projectId, event) => {
        published.push(event);
      }),
    );

    expect(pool.files.find((file) => file.metadata.source_path === "index.html")?.deleted_at).toBeString();
    expect(result.deletedPaths).toEqual(["index.html"]);
    expect(published).toEqual([
      {
        type: "project_file_ready",
        payload: {
          task_id: FakePool.taskId,
          session_id: FakePool.sessionId,
          paths: ["index.html"],
        },
      },
    ]);
  });

  test("does not publish a raw claimed deletion when no tombstone commits", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const legacyTaskRoot = join(workspaceParent, FakePool.taskId);
    await mkdir(legacyTaskRoot);
    await writeFile(join(legacyTaskRoot, "ghost.txt"), "ghost", "utf8");
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: legacyTaskRoot,
      sourceKind: "agent_write",
      storage,
    });
    const ghost = pool.files.find((file) => file.metadata.source_path === "ghost.txt");
    if (!ghost) throw new Error("expected synced ghost file");
    ghost.metadata.task_id = "99999999-9999-4999-8999-999999999999";
    await unlink(join(legacyTaskRoot, "ghost.txt"));
    const published: Array<{ type: string; payload: Record<string, unknown> }> = [];

    const result = await syncWorkspaceToProjectFilesAndPublishReady(
      pool as unknown as PgPool,
      {
        taskId: FakePool.taskId,
        sessionId: FakePool.sessionId,
        cwdPath: legacyTaskRoot,
        sourceKind: "agent_write",
        storage,
        touchedFiles: [{ path: "ghost.txt", deleted: true }],
      },
      fakeProjectEventBus(async (_projectId, event) => {
        published.push(event);
      }),
    );

    expect(result.deletedPaths).toEqual([]);
    expect(ghost.deleted_at).toBeNull();
    expect(published).toEqual([]);
  });

  test("does not return or publish a tombstone when its transaction rolls back", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const legacyTaskRoot = join(workspaceParent, FakePool.taskId);
    await mkdir(legacyTaskRoot);
    await writeFile(join(legacyTaskRoot, "rollback.txt"), "rollback", "utf8");
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: legacyTaskRoot,
      sourceKind: "agent_write",
      storage,
    });
    await unlink(join(legacyTaskRoot, "rollback.txt"));
    pool.failNextCommit = true;
    const published: Array<{ type: string; payload: Record<string, unknown> }> = [];

    await expect(
      syncWorkspaceToProjectFilesAndPublishReady(
        pool as unknown as PgPool,
        {
          taskId: FakePool.taskId,
          sessionId: FakePool.sessionId,
          cwdPath: legacyTaskRoot,
          sourceKind: "agent_write",
          storage,
          touchedFiles: [{ path: "rollback.txt", deleted: true }],
        },
        fakeProjectEventBus(async (_projectId, event) => {
          published.push(event);
        }),
      ),
    ).rejects.toThrow("forced commit failure");

    expect(pool.files.find((file) => file.metadata.source_path === "rollback.txt")?.deleted_at).toBeNull();
    expect(published).toEqual([]);
  });

  test("publishes a mixed rename event from the committed create and tombstone", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    await rename(join(root, "index.html"), join(root, "renamed.html"));
    const published: Array<{ type: string; payload: Record<string, unknown> }> = [];

    const result = await syncWorkspaceToProjectFilesAndPublishReady(
      pool as unknown as PgPool,
      {
        taskId: FakePool.taskId,
        sessionId: FakePool.sessionId,
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
        touchedFiles: [
          { path: "index.html", deleted: true },
          { path: "renamed.html", deleted: false },
        ],
      },
      fakeProjectEventBus(async (_projectId, event) => {
        published.push(event);
      }),
    );

    expect(result.deletedPaths).toEqual(["index.html"]);
    expect(published).toEqual([
      {
        type: "project_file_ready",
        payload: {
          task_id: FakePool.taskId,
          session_id: FakePool.sessionId,
          paths: ["renamed.html", "index.html"],
        },
      },
    ]);
  });

  test("project_file_ready publication is best-effort after a successful sync", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const bus = fakeProjectEventBus(async () => {
      throw new Error("redis unavailable");
    });

    const result = await syncWorkspaceToProjectFilesAndPublishReady(
      pool as unknown as PgPool,
      {
        taskId: FakePool.taskId,
        sessionId: FakePool.sessionId,
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
      },
      bus,
    );

    expect(result.synced).toBe(2);
    expect(pool.versions).toHaveLength(2);
  });

  test("mirrors normal generated assets with their workspace-relative paths", async () => {
    await writeFile(join(root, "images", "hero.png"), "png", "utf-8");
    await writeFile(join(root, "videos", "demo.mp4"), "mp4", "utf-8");
    await writeFile(join(root, "assets", "app.css"), "body{background:url('./fonts/studio.woff2')}", "utf-8");
    await writeFile(join(root, "assets", "app.js"), "console.log('ok')", "utf-8");
    await writeFile(join(root, "assets", "fonts", "studio.woff2"), "font", "utf-8");
    const pool = new FakePool();
    const storage = new MemoryStorage();

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      checkpointId: FakePool.checkpointId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });

    expect(result.synced).toBe(7);
    expect(pool.files.map((file) => file.metadata.source_path).sort()).toEqual([
      "assets/app.css",
      "assets/app.js",
      "assets/fonts/studio.woff2",
      "images/hero.png",
      "index.html",
      "pages/about.html",
      "videos/demo.mp4",
    ]);
  });

  test("preserves distinct logical paths when generated assets have identical bytes", async () => {
    await writeFile(join(root, "images", "hero.png"), "shared-asset", "utf-8");
    await writeFile(join(root, "assets", "hero-copy.png"), "shared-asset", "utf-8");
    const pool = new FakePool();
    const storage = new MemoryStorage();

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      checkpointId: FakePool.checkpointId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });

    expect(result.synced).toBe(4);
    expect(result.skipped.duplicate_content).toBeUndefined();
    expect(pool.files.map((file) => file.metadata.source_path)).toContain("images/hero.png");
    expect(pool.files.map((file) => file.metadata.source_path)).toContain("assets/hero-copy.png");
  });

  test("syncs generated video assets above the default document cap", async () => {
    const largeVideoBytes = Buffer.alloc(20 * 1024 * 1024 + 1, 1);
    await writeFile(join(root, "videos", "large-demo.mp4"), largeVideoBytes);
    const pool = new FakePool();
    const storage = new MemoryStorage();

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      checkpointId: FakePool.checkpointId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });

    expect(result.synced).toBe(3);
    expect(result.skipped.oversized).toBeUndefined();
    expect(pool.files.map((file) => file.metadata.source_path)).toContain("videos/large-demo.mp4");
    expect(storage.puts).toContainEqual(
      expect.objectContaining({
        contentType: "video/mp4",
        sizeBytes: largeVideoBytes.byteLength,
      }),
    );
  });

  test("projects a shell move into references/ as add + tombstone, never a net vanish", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await mkdir(join(root, "images/ads/gojiberry-ai"), { recursive: true });
    await writeFile(join(root, "images/ads/gojiberry-ai/ad-1.png"), "png-1", "utf-8");
    await writeFile(join(root, "images/ads/gojiberry-ai/ad-2.png"), "png-2", "utf-8");

    const first = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [
        { path: "images/ads/gojiberry-ai/ad-1.png", deleted: false },
        { path: "images/ads/gojiberry-ai/ad-2.png", deleted: false },
      ],
    });
    expect(first.synced).toBe(2);

    // Turn 2 shell shape from the Production incident:
    // mkdir -p references/ads/gojiberry-ai && mv images/... references/... && rmdir images chain.
    await mkdir(join(root, "references/ads/gojiberry-ai"), { recursive: true });
    await rename(join(root, "images/ads/gojiberry-ai/ad-1.png"), join(root, "references/ads/gojiberry-ai/ad-1.png"));
    await rename(join(root, "images/ads/gojiberry-ai/ad-2.png"), join(root, "references/ads/gojiberry-ai/ad-2.png"));
    await rm(join(root, "images"), { recursive: true });

    const second = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [
        { path: "images/ads/gojiberry-ai/ad-1.png", deleted: true },
        { path: "images/ads/gojiberry-ai/ad-2.png", deleted: true },
        { path: "references/ads/gojiberry-ai/ad-1.png", deleted: false },
        { path: "references/ads/gojiberry-ai/ad-2.png", deleted: false },
      ],
    });

    expect(second.syncedPaths.sort()).toEqual([
      "references/ads/gojiberry-ai/ad-1.png",
      "references/ads/gojiberry-ai/ad-2.png",
    ]);
    expect(second.deletedPaths.sort()).toEqual([
      "images/ads/gojiberry-ai/ad-1.png",
      "images/ads/gojiberry-ai/ad-2.png",
    ]);
    const livePaths = pool.files
      .filter((file) => file.deleted_at === null)
      .map((file) => file.metadata.source_path)
      .sort();
    expect(livePaths).toEqual(["references/ads/gojiberry-ai/ad-1.png", "references/ads/gojiberry-ai/ad-2.png"]);
    const tombstonedPaths = pool.files
      .filter((file) => file.deleted_at !== null)
      .map((file) => file.metadata.source_path)
      .sort();
    expect(tombstonedPaths).toEqual(["images/ads/gojiberry-ai/ad-1.png", "images/ads/gojiberry-ai/ad-2.png"]);
    // rmdir'd chain collapses deepest-first; the new references chain stays live.
    expect(second.deletedFolderPaths).toEqual(["images/ads/gojiberry-ai", "images/ads", "images"]);
    const liveFolderNames = pool.folders
      .filter((folder) => folder.deleted_at === null)
      .map((folder) => folder.name)
      .sort();
    expect(liveFolderNames).toEqual(["ads", "gojiberry-ai", "references"]);
  });

  test("projects a shell rename as a new row plus tombstone without touching the folder", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await writeFile(join(root, "pages/old.html"), "<h1>Same</h1>", "utf-8");
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [{ path: "pages/old.html", deleted: false }],
    });

    await rename(join(root, "pages/old.html"), join(root, "pages/new.html"));
    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [
        { path: "pages/new.html", deleted: false },
        { path: "pages/old.html", deleted: true },
      ],
    });

    // Identical bytes at a new path must not be dropped as duplicate_content.
    expect(result.syncedPaths).toEqual(["pages/new.html"]);
    expect(result.deletedPaths).toEqual(["pages/old.html"]);
    expect(result.deletedFolderPaths).toEqual([]);
    const pagesFolder = pool.folders.find((folder) => folder.name === "pages");
    expect(pagesFolder?.deleted_at).toBeNull();
  });

  test("tombstones a live empty folder chain from an authoritative bare-rmdir observation", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await mkdir(join(root, "empty/deep"), { recursive: true });
    await writeFile(join(root, "empty/deep/seed.txt"), "seed", "utf-8");
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [{ path: "empty/deep/seed.txt", deleted: false }],
    });
    await rm(join(root, "empty/deep/seed.txt"));
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [{ path: "empty/deep/seed.txt", deleted: true }],
    });
    await rm(join(root, "empty"), { recursive: true });

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [
        { path: "empty/deep", deleted: true, kind: "directory" },
        { path: "empty", deleted: true, kind: "directory" },
      ],
    });

    expect(result.deletedPaths).toEqual([]);
    expect(result.deletedFolderPaths).toEqual(["empty/deep", "empty"]);
  });

  test("turn-scoped deletion under references/ tombstones the projected row", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await mkdir(join(root, "references/ads"), { recursive: true });
    await writeFile(join(root, "references/ads/ad.png"), "png", "utf-8");
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [{ path: "references/ads/ad.png", deleted: false }],
    });

    await rm(join(root, "references/ads"), { recursive: true });
    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [{ path: "references/ads/ad.png", deleted: true }],
    });

    expect(result.deletedPaths).toEqual(["references/ads/ad.png"]);
    expect(result.deletedFolderPaths).toEqual(["references/ads"]);
  });

  test("turn-scoped imports add, move, and delete remain durable", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await mkdir(join(root, "drafts"), { recursive: true });
    await writeFile(join(root, "drafts/brand.md"), "brand", "utf-8");
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [{ path: "drafts/brand.md", deleted: false }],
    });

    await mkdir(join(root, "imports/brand"), { recursive: true });
    await rename(join(root, "drafts/brand.md"), join(root, "imports/brand/guide.md"));
    const moved = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [
        { path: "drafts/brand.md", deleted: true },
        { path: "imports/brand/guide.md", deleted: false },
      ],
    });
    expect(moved.syncedPaths).toEqual(["imports/brand/guide.md"]);
    expect(moved.deletedPaths).toEqual(["drafts/brand.md"]);

    await rm(join(root, "imports/brand"), { recursive: true });
    const deleted = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [{ path: "imports/brand/guide.md", deleted: true }],
    });
    expect(deleted.deletedPaths).toEqual(["imports/brand/guide.md"]);
    expect(deleted.deletedFolderPaths).toEqual(["imports/brand"]);
  });

  test("keeps a folder row alive while the DB still holds a live file under it", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await mkdir(join(root, "docs"), { recursive: true });
    await writeFile(join(root, "docs/kept.md"), "keep", "utf-8");
    await writeFile(join(root, "docs/gone.md"), "gone", "utf-8");
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [
        { path: "docs/kept.md", deleted: false },
        { path: "docs/gone.md", deleted: false },
      ],
    });

    // The directory vanished but only one deletion was reported: kept.md's row
    // stays live, so the folder must not be tombstoned out from under it.
    await rm(join(root, "docs"), { recursive: true });
    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [{ path: "docs/gone.md", deleted: true }],
    });

    expect(result.deletedPaths).toEqual(["docs/gone.md"]);
    expect(result.deletedFolderPaths).toEqual([]);
    expect(pool.folders.find((folder) => folder.name === "docs")?.deleted_at).toBeNull();
  });

  test("projects an agent-created empty directory chain into project folders", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await mkdir(join(root, "cleanup-proof/archive/obsolete"), { recursive: true });

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [
        { path: "cleanup-proof", deleted: false, kind: "directory" },
        { path: "cleanup-proof/archive", deleted: false, kind: "directory" },
        { path: "cleanup-proof/archive/obsolete", deleted: false, kind: "directory" },
      ],
    });

    expect(result.createdFolderPaths).toEqual([
      "cleanup-proof",
      "cleanup-proof/archive",
      "cleanup-proof/archive/obsolete",
    ]);
    const byName = new Map(pool.folders.map((folder) => [folder.name, folder]));
    const rootFolder = byName.get("cleanup-proof");
    const archiveFolder = byName.get("archive");
    const obsoleteFolder = byName.get("obsolete");
    expect(rootFolder?.deleted_at).toBeNull();
    expect(archiveFolder?.parent_folder_id).toBe(rootFolder?.id ?? "missing-parent");
    expect(obsoleteFolder?.parent_folder_id).toBe(archiveFolder?.id ?? "missing-parent");
    expect(result.synced).toBe(0);
  });

  test("projects ordinary hidden directories, including user-owned .studio, while skipping missing directories", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await mkdir(join(root, ".github/workflows"), { recursive: true });
    await mkdir(join(root, ".agents/skills"), { recursive: true });
    await mkdir(join(root, ".studio/refs/project-files"), { recursive: true });
    await mkdir(join(root, "artifacts/deploys"), { recursive: true });

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [
        { path: ".github/workflows", deleted: false, kind: "directory" },
        { path: ".agents/skills", deleted: false, kind: "directory" },
        { path: ".studio/refs/project-files", deleted: false, kind: "directory" },
        { path: "artifacts/deploys", deleted: false, kind: "directory" },
        { path: "ghost", deleted: false, kind: "directory" },
      ],
    });

    expect(result.createdFolderPaths).toEqual([
      ".agents/skills",
      ".github/workflows",
      "artifacts/deploys",
      ".studio/refs/project-files",
    ]);
    expect(result.skippedFiles).not.toContainEqual({ path: ".github/workflows", reason: "unsafe_path" });
    expect(result.skippedFiles).not.toContainEqual({ path: ".agents/skills", reason: "unsafe_path" });
    expect(pool.folders.map((folder) => folder.name).sort()).toEqual([
      ".agents",
      ".github",
      ".studio",
      "artifacts",
      "deploys",
      "project-files",
      "refs",
      "skills",
      "workflows",
    ]);
  });

  test("an ordinary hidden-directory-only turn has no unsaved-path warning", async () => {
    const pool = new FakePool();
    await mkdir(join(root, ".github/workflows"), { recursive: true });

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage: new MemoryStorage(),
      touchedFiles: [{ path: ".github/workflows", deleted: false, kind: "directory" }],
    });

    expect(result.createdFolderPaths).toEqual([".github/workflows"]);
    expect(result.skipped).toEqual({});
    expect(result.skippedFiles).toBeUndefined();
  });

  test("reuses an existing live folder row case-insensitively when projecting a chain", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    pool.folders.push({ id: "folder-existing", parent_folder_id: null, name: "Cleanup-Proof", deleted_at: null });
    await mkdir(join(root, "cleanup-proof/archive"), { recursive: true });

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      touchedFiles: [{ path: "cleanup-proof/archive", deleted: false, kind: "directory" }],
    });

    expect(result.createdFolderPaths).toEqual(["cleanup-proof/archive"]);
    expect(pool.folders.filter((folder) => folder.name.toLowerCase() === "cleanup-proof")).toHaveLength(1);
    expect(pool.folders.find((folder) => folder.name === "archive")?.parent_folder_id).toBe("folder-existing");
  });

  test("keeps a nested reference HTML file out of root-site auto-publish", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const published: string[] = [];
    await mkdir(join(root, "references/site"), { recursive: true });
    await writeFile(join(root, "references/site/index.html"), "<h1>Clone</h1>", "utf-8");

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      autoPublishSites: true,
      autoPublishGeneratedSite: async (args) => {
        published.push(String(args.sourceFileId));
        return { status: "skipped_non_html" };
      },
      touchedFiles: [{ path: "references/site/index.html", deleted: false }],
    });

    expect(result.syncedPaths).toEqual(["references/site/index.html"]);
    expect(published).toEqual([]);
  });

  test("syncs ordinary deploy output through the same project policy", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();
    await writeFile(join(root, "artifacts", "deploys", "deploy-local", "slide-01.html"), "<h1>Slide</h1>");

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      checkpointId: FakePool.checkpointId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });

    expect(result.syncedPaths).toContain("artifacts/deploys/deploy-local/slide-01.html");
  });

  test("creates a new version when an existing project file checksum changes", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();

    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      checkpointId: FakePool.checkpointId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    await writeFile(join(root, "index.html"), "<h1>Updated</h1>", "utf-8");

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      checkpointId: FakePool.checkpointId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });

    const indexFile = pool.files.find((file) => file.name === "index.html");
    expect(result.synced).toBe(1);
    expect(pool.files).toHaveLength(2);
    expect(pool.versions.filter((version) => version.file_id === indexFile?.id)).toHaveLength(2);
  });

  test("does not version a cosmetic HTML re-emit (same render, different bytes)", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();

    // Seed a formatted index.html, then re-emit it with a different amount of
    // whitespace + a different comment but identical rendered content — the
    // agent's typical per-turn churn.
    await writeFile(join(root, "index.html"), "<body>\n  <!-- rev 1 -->\n  <h1>Calc</h1>\n</body>", "utf-8");
    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    expect(pool.versions.filter((v) => pool.files.find((f) => f.id === v.file_id)?.name === "index.html")).toHaveLength(
      1,
    );

    await writeFile(join(root, "index.html"), "<body>\n\t\t<!-- rev 2 -->\n\t\t<h1>Calc</h1>\n</body>", "utf-8");

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });

    expect(result.skipped.unchanged).toBe(2);
    expect(pool.versions.filter((v) => pool.files.find((f) => f.id === v.file_id)?.name === "index.html")).toHaveLength(
      1,
    );
  });

  test("skips re-inserting a root file whose identical copy was moved into a folder", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();

    await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      checkpointId: FakePool.checkpointId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
    expect(pool.files).toHaveLength(2);

    const movedFile = pool.files.find((file) => file.name === "index.html");
    if (!movedFile) throw new Error("expected index.html to be synced");
    movedFile.parent_folder_id = "66666666-6666-4666-8666-666666666666";

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: FakePool.taskId,
      sessionId: FakePool.sessionId,
      checkpointId: FakePool.checkpointId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });

    expect(result.synced).toBe(0);
    expect(result.skipped.duplicate_content).toBe(1);
    expect(result.skipped.unchanged).toBe(1);
    expect(pool.files.filter((file) => file.name === "index.html")).toHaveLength(1);
    expect(pool.files).toHaveLength(2);
  });

  test("isolates generated site auto-publish failures from file sync", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();

    const result = await syncWorkspaceToProjectFilesAndPublishReady(
      pool as unknown as PgPool,
      {
        taskId: FakePool.taskId,
        sessionId: FakePool.sessionId,
        checkpointId: FakePool.checkpointId,
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
        autoPublishSites: true,
        autoPublishGeneratedSite: async () => {
          throw new Error("publish storage unavailable");
        },
      },
      fakeProjectEventBus(async () => {}),
    );

    expect(result.synced).toBe(2);
    // A failed publish is reported as a failed publish, never as a skipped file.
    expect(result.skipped.site_auto_publish_failed).toBeUndefined();
    expect(result.autoPublishFailures).toEqual([{ path: "index.html", message: "publish storage unavailable" }]);
    expect(pool.files.map((file) => file.metadata.source_path).sort()).toEqual(["index.html", "pages/about.html"]);
  });

  describe("a turn that changes many pages of one site", () => {
    async function writeStaticExport(): Promise<void> {
      for (const page of ["about", "blog", "blog/first-post", "pricing"]) {
        await mkdir(join(root, "out", page), { recursive: true });
        await writeFile(join(root, "out", page, "index.html"), `<h1>${page}</h1>`, "utf-8");
      }
      await writeFile(join(root, "out/index.html"), "<h1>Home</h1>", "utf-8");
    }

    async function syncWithPublisher(
      publish: NonNullable<Parameters<typeof syncWorkspaceToProjectFiles>[1]["autoPublishGeneratedSite"]>,
    ) {
      return syncWorkspaceToProjectFilesAndPublishReady(
        new FakePool() as unknown as PgPool,
        {
          taskId: FakePool.taskId,
          sessionId: FakePool.sessionId,
          checkpointId: FakePool.checkpointId,
          cwdPath: root,
          sourceKind: "agent_write",
          storage: new MemoryStorage(),
          autoPublishSites: true,
          autoPublishGeneratedSite: publish,
        },
        fakeProjectEventBus(async () => {}),
      );
    }

    test("publishes the site once, not once per changed page", async () => {
      await writeStaticExport();
      const published: string[] = [];

      const result = await syncWithPublisher(async (args) => {
        published.push(args.sourceFileId);
        return { status: "published", publishId: "publish-1", siteId: "site-1", url: "https://site.example" };
      });

      expect(result.syncedPaths).toEqual(
        expect.arrayContaining(["index.html", "out/index.html", "out/blog/first-post/index.html"]),
      );
      expect(published).toHaveLength(1);
      expect(result.autoPublishResults?.map((publication) => publication.status)).toEqual(["published"]);
    });

    test("falls back to an earlier page only when the chosen page has no usable source", async () => {
      await writeStaticExport();
      let calls = 0;

      const result = await syncWithPublisher(async () => {
        calls++;
        return calls === 1
          ? { status: "skipped_missing_source" }
          : { status: "published", publishId: "publish-1", siteId: "site-1", url: "https://site.example" };
      });

      expect(calls).toBe(2);
      expect(result.autoPublishResults?.map((publication) => publication.status)).toEqual([
        "skipped_missing_source",
        "published",
      ]);
    });

    test("reports a failed site publish once instead of retrying it for every page", async () => {
      await writeStaticExport();
      let calls = 0;

      const result = await syncWithPublisher(async () => {
        calls++;
        throw new Error("publish storage unavailable");
      });

      expect(calls).toBe(1);
      expect(result.autoPublishFailures).toHaveLength(1);
    });
  });

  test("surfaces ambiguous generated site assets without failing workspace sync", async () => {
    const pool = new FakePool();
    const storage = new MemoryStorage();

    const result = await syncWorkspaceToProjectFilesAndPublishReady(
      pool as unknown as PgPool,
      {
        taskId: FakePool.taskId,
        sessionId: FakePool.sessionId,
        checkpointId: FakePool.checkpointId,
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
        autoPublishSites: true,
        autoPublishGeneratedSite: async () => {
          throw new AmbiguousSitePublishAssetsError([{ path: "assets/app.css", claimants: ["assets/app.css"] }]);
        },
      },
      fakeProjectEventBus(async () => {}),
    );

    expect(result.autoPublishFailures).toEqual([
      {
        path: "index.html",
        message: expect.stringMatching(/^ambiguous_assets: \["assets\/app\.css"\]\n/),
        ambiguousAssets: ["assets/app.css"],
      },
    ]);
  });

  test("logs each typed asset publish failure without logging private paths", async () => {
    const cases = [
      {
        error: new AmbiguousSitePublishAssetsError([
          { path: "customer-secret.css", claimants: ["customer-secret.css"] },
        ]),
        errorCode: "AMBIGUOUS_SITE_ASSETS",
        reason: "ambiguous_generated_asset",
      },
      { error: new Error("storage unavailable"), errorCode: null, reason: null },
    ] as const;

    for (const testCase of cases) {
      const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        await syncWorkspaceToProjectFilesAndPublishReady(
          new FakePool() as unknown as PgPool,
          {
            taskId: FakePool.taskId,
            sessionId: FakePool.sessionId,
            checkpointId: FakePool.checkpointId,
            cwdPath: root,
            sourceKind: "agent_write",
            storage: new MemoryStorage(),
            autoPublishSites: true,
            autoPublishGeneratedSite: async () => {
              throw testCase.error;
            },
          },
          fakeProjectEventBus(async () => {}),
        );

        const events = stderr.mock.calls
          .map(([chunk]) => String(chunk).trim())
          .flatMap((line) => {
            try {
              return [JSON.parse(line) as Record<string, unknown>];
            } catch {
              return [];
            }
          })
          .filter((entry) => entry.event === "site_publish_asset_unresolved");

        if (testCase.errorCode === null) {
          expect(events).toEqual([]);
        } else {
          expect(events).toHaveLength(1);
          expect(events[0]).toMatchObject({
            task_id: FakePool.taskId,
            session_id: FakePool.sessionId,
            error_code: testCase.errorCode,
            reason: testCase.reason,
          });
          expect(JSON.stringify(events)).not.toContain("customer-secret");
          expect(JSON.stringify(events)).not.toContain("Customer Name");
        }
      } finally {
        stderr.mockRestore();
      }
    }
  });

  test("summarizes persisted auto-publish failures without customer paths or messages", () => {
    const summary = summarizeSiteAutoPublishFailures([
      {
        path: "private/customer/index.html",
        message: "missing secret-customer-logo.svg",
        ambiguousAssets: ["secret-customer-logo.svg"],
      },
      {
        path: "private/customer/deck.html",
        message: "storage unavailable for Customer Name (1).png",
      },
    ]);

    expect(summary).toEqual({ count: 2, reasons: ["ambiguous_generated_asset", "other"] });
    expect(JSON.stringify(summary)).not.toContain("customer");
    expect(JSON.stringify(summary)).not.toContain("Customer Name");
  });

  test("builds a sanitized user notice that does not assume a prior live version", () => {
    const failures = [
      {
        path: "private/customer/index.html",
        message: "storage unavailable for Customer Name.png",
      },
    ];

    const notice = buildSiteAutoPublishFailureNotice(failures);

    expect(notice).toBe(
      "Studio could not publish 1 site update. Failed updates did not publish new versions. Any prior live versions for those sites remain available. Ask the agent to check the site's output files and publish again.",
    );
    expect(JSON.stringify(notice)).not.toContain("customer");
    expect(JSON.stringify(notice)).not.toContain("Customer Name");
    expect(buildSiteAutoPublishFailureNotice([])).toBeNull();
  });

  test("reports mixed auto-publish outcomes without hiding successful updates", () => {
    const notice = buildSiteAutoPublishFailureNotice(
      [{ path: "private/customer/index.html", message: "publish failed" }],
      1,
    );

    expect(notice).toBe(
      "Studio published 1 site update, but could not publish 1 other site update. Failed updates did not publish new versions. Any prior live versions for those sites remain available. Ask the agent to check the site's output files and publish again.",
    );
    expect(JSON.stringify(notice)).not.toContain("customer");
  });

  test("counts only publication outcomes that activated a new snapshot", () => {
    expect(
      countPublishedSiteUpdates([
        { path: "published.html", status: "published", publishId: "publish", siteId: "site", url: "https://site.test" },
        { path: "superseded.html", status: "superseded", publishId: "publish", siteId: "site" },
        { path: "custom.html", status: "skipped_custom_domain" },
        { path: "missing.html", status: "skipped_missing_site" },
      ]),
    ).toBe(1);
    expect(countPublishedSiteUpdates(undefined)).toBe(0);
  });

  test("auto-publishes generated sites after the whole workspace batch is synced", async () => {
    await writeFile(join(root, "style.css"), "body { color: black; }", "utf-8");
    const pool = new FakePool();
    const storage = new MemoryStorage();
    const publishObservations: boolean[] = [];
    const order: string[] = [];
    const timingMarks = createTurnTimingMarks();
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);

    const result = await syncWorkspaceToProjectFilesAndPublishReady(
      pool as unknown as PgPool,
      {
        taskId: FakePool.taskId,
        sessionId: FakePool.sessionId,
        checkpointId: FakePool.checkpointId,
        cwdPath: root,
        sourceKind: "agent_write",
        storage,
        autoPublishSites: true,
        timingMarks,
        autoPublishGeneratedSite: async () => {
          order.push("auto_publish");
          publishObservations.push(pool.files.some((file) => file.name === "style.css"));
          return {
            status: "published" as const,
            publishId: "88888888-8888-4888-8888-888888888888",
            siteId: "99999999-9999-4999-8999-999999999999",
            url: "https://launch.example.test/",
            warnings: [
              {
                code: "MISSING_SITE_ASSETS" as const,
                message: "Some referenced assets are unavailable and may return 404." as const,
                missing_assets: ["assets/missing.png"],
              },
            ],
          };
        },
      },
      fakeProjectEventBus(async () => {
        order.push("project_file_ready");
      }),
    );

    expect(result.synced).toBe(3);
    expect(timingMarks.toLifecycleMetadata()).toMatchObject({
      project_sync_ms: expect.any(Number),
      auto_publish_ms: expect.any(Number),
      project_sync_files: 3,
      project_sync_bytes: expect.any(Number),
    });
    expect(order).toEqual(["project_file_ready", "auto_publish"]);
    expect(publishObservations).toEqual([true]);
    expect(result.autoPublishResults).toEqual([
      {
        path: "index.html",
        status: "published",
        publishId: "88888888-8888-4888-8888-888888888888",
        siteId: "99999999-9999-4999-8999-999999999999",
        url: "https://launch.example.test/",
        warnings: [expect.objectContaining({ code: "MISSING_SITE_ASSETS" })],
      },
    ]);
    expect(JSON.stringify(stderr.mock.calls)).toContain("missing_generated_asset");
    expect(JSON.stringify(stderr.mock.calls)).not.toContain("assets/missing.png");
    stderr.mockRestore();
    expect(pool.files.map((file) => file.metadata.source_path).sort()).toEqual([
      "index.html",
      "pages/about.html",
      "style.css",
    ]);
  });
});

class FakePool {
  static taskId = "11111111-1111-4111-8111-111111111111";
  static teamId = "22222222-2222-4222-8222-222222222222";
  static projectId = "33333333-3333-4333-8333-333333333333";
  static sessionId = "44444444-4444-4444-8444-444444444444";
  static checkpointId = "55555555-5555-4555-8555-555555555555";
  workspaceModelEnabled = true;

  files: Array<{
    id: string;
    name: string;
    storage_path: string;
    current_version_id: string | null;
    parent_folder_id: string | null;
    deleted_at: string | null;
    metadata: Record<string, string>;
    upload_status?: string;
    purpose?: string | null;
  }> = [];
  folders: Array<{ id: string; parent_folder_id: string | null; name: string; deleted_at: string | null }> = [];
  versions: Array<{
    id: string;
    file_id: string;
    version_number: number;
    storage_path: string;
    size_bytes: number;
    checksum_sha256: string;
  }> = [];
  private providerOptions: Record<string, unknown> = {};
  beforeSeedStateWrite?: () => Promise<void>;
  deleteOnNextProjectFileLock: string | null = null;
  sessionCwdPath: string | null = null;
  commitCount = 0;
  failNextCommit = false;
  private transactionFilesSnapshot: FakePool["files"] | null = null;

  setWorkspaceSeedState(state: WorkspaceSeedState): void {
    this.providerOptions[WORKSPACE_SEED_STATE_PROVIDER_OPTION] = structuredClone(state);
  }

  setWorkspaceSeedProviderOption(state: unknown): void {
    this.providerOptions[WORKSPACE_SEED_STATE_PROVIDER_OPTION] = structuredClone(state);
  }

  workspaceSeedState(): WorkspaceSeedState | undefined {
    return this.providerOptions[WORKSPACE_SEED_STATE_PROVIDER_OPTION] as WorkspaceSeedState | undefined;
  }

  async query<T>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    return this.handle<T>(sql, params);
  }

  async connect(): Promise<{
    query: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[]; rowCount: number }>;
    release: () => void;
  }> {
    return {
      query: async <T>(sql: string, params: unknown[] = []) => this.handle<T>(sql, params),
      release: () => undefined,
    };
  }

  private async handle<T>(sql: string, params: unknown[]): Promise<{ rows: T[]; rowCount: number }> {
    if (sql === "SELECT workspace_model_enabled FROM projects WHERE id = $1") {
      expect(params[0]).toBe(FakePool.projectId);
      return rows([{ workspace_model_enabled: this.workspaceModelEnabled }] as T[]);
    }
    if (sql.includes("workspace_touched_chat_attachment_deletion_candidates")) {
      const deletedPaths = new Set((params[1] as string[]) ?? []);
      const legacyProjectedFileIds = new Set((params[2] as string[]) ?? []);
      return rows(
        this.files
          .filter(
            (file) =>
              file.deleted_at === null &&
              file.current_version_id !== null &&
              file.purpose === params[3] &&
              (deletedPaths.has(file.metadata.source_path ?? "") || legacyProjectedFileIds.has(file.id)),
          )
          .map((file) => ({
            id: file.id,
            kind: "file",
            name: file.name,
            source_path: file.metadata.source_path,
            workspace_model_enabled: this.workspaceModelEnabled,
          })) as T[],
      );
    }
    if (sql.includes("workspace_unowned_deletion_candidates")) {
      const deletedPaths = new Set((params[1] as string[]) ?? []);
      const ownedSourceKinds = new Set((params[2] as string[]) ?? []);
      const legacyProjectedFileIds = new Set((params[3] as string[]) ?? []);
      return rows(
        this.files
          .filter(
            (file) =>
              file.deleted_at === null &&
              (deletedPaths.has(file.metadata.source_path ?? "") || legacyProjectedFileIds.has(file.id)) &&
              !ownedSourceKinds.has(file.metadata.source_kind ?? ""),
          )
          .flatMap((file) => {
            const version = this.versions.find((candidate) => candidate.id === file.current_version_id);
            return version
              ? [
                  {
                    id: file.id,
                    kind: "file",
                    name: file.name,
                    source_path: file.metadata.source_path,
                    workspace_model_enabled: this.workspaceModelEnabled,
                    storage_path: version.storage_path,
                    size_bytes: version.size_bytes,
                    checksum_sha256: version.checksum_sha256,
                    mime_type: "text/plain",
                  },
                ]
              : [];
          }) as T[],
      );
    }
    if (sql === "SELECT set_config($1, 'on', true)") {
      expect(params[0]).toBe("somic.workspace_sync_projection");
      return rows([] as T[]);
    }
    if (sql === "BEGIN") {
      this.transactionFilesSnapshot = structuredClone(this.files);
      return rows([] as T[]);
    }
    if (sql === "ROLLBACK") {
      if (this.transactionFilesSnapshot) this.files = this.transactionFilesSnapshot;
      this.transactionFilesSnapshot = null;
      return rows([] as T[]);
    }
    if (sql === "COMMIT") {
      if (this.failNextCommit) {
        this.failNextCommit = false;
        throw new Error("forced commit failure");
      }
      this.commitCount += 1;
      this.transactionFilesSnapshot = null;
      return rows([] as T[]);
    }
    if (sql.includes("JOIN agent_sessions AS candidate")) {
      return rows([{ provider_options: this.providerOptions }] as T[]);
    }
    if (sql.includes("SELECT id FROM tasks") && sql.includes("FOR UPDATE")) {
      return rows([{ id: FakePool.taskId }] as T[]);
    }
    if (sql.includes("pg_advisory_xact_lock")) return rows([] as T[]);
    if (sql.includes("SELECT id FROM projects WHERE id = $1 FOR KEY SHARE")) {
      return rows([{ id: String(params[0]) }] as T[]);
    }
    if (sql.includes("FROM agent_sessions") && sql.includes("FOR UPDATE")) {
      return rows([{ id: FakePool.sessionId, provider_options: this.providerOptions }] as T[]);
    }
    if (sql.includes("UPDATE agent_sessions") && sql.includes("jsonb_set")) {
      const beforeSeedStateWrite = this.beforeSeedStateWrite;
      this.beforeSeedStateWrite = undefined;
      await beforeSeedStateWrite?.();
      this.providerOptions[String(params[1])] = JSON.parse(String(params[2])) as unknown;
      return rows([{ provider_options: this.providerOptions }] as T[]);
    }
    if (sql.includes("SELECT id, team_id, project_id") && sql.includes("FROM tasks")) {
      return rows([
        { id: String(params[0]), team_id: FakePool.teamId, project_id: FakePool.projectId, created_by: "user" },
      ] as T[]);
    }
    if (sql.includes("SELECT id FROM tasks") && sql.includes("project_id = $2")) {
      const matches = params[0] === FakePool.taskId && params[1] === FakePool.projectId;
      return rows(matches ? ([{ id: FakePool.taskId }] as T[]) : ([] as T[]));
    }
    if (sql.includes("FROM agent_sessions") && sql.includes("cwd_path")) {
      const matches = params[0] === FakePool.sessionId && params[1] === FakePool.taskId && this.sessionCwdPath !== null;
      return rows(matches ? ([{ cwd_path: this.sessionCwdPath }] as T[]) : ([] as T[]));
    }
    if (sql.includes("FROM project_folders") && sql.includes("lower(name) = lower($3)")) {
      const parentFolderId = (params[1] as string | null) ?? null;
      const name = String(params[2]);
      const found = this.folders.find(
        (folder) =>
          folder.parent_folder_id === parentFolderId &&
          folder.name.toLowerCase() === name.toLowerCase() &&
          folder.deleted_at === null,
      );
      return rows(found ? ([{ id: found.id }] as T[]) : ([] as T[]));
    }
    if (sql.includes("SELECT deleted_at FROM project_folders")) {
      const found = this.folders.find((folder) => folder.id === params[0]);
      return rows(found ? ([{ deleted_at: found.deleted_at }] as T[]) : ([] as T[]));
    }
    if (sql.includes("FROM project_folders") && sql.includes("parent_folder_id = $2")) {
      const found = this.folders.find((folder) => folder.parent_folder_id === params[1] && folder.deleted_at === null);
      return rows(found ? ([{ id: found.id }] as T[]) : ([] as T[]));
    }
    if (sql.includes("UPDATE project_folders") && sql.includes("SET deleted_at = NOW()")) {
      const folder = this.folders.find((candidate) => candidate.id === params[0] && candidate.deleted_at === null);
      if (folder) folder.deleted_at = new Date().toISOString();
      return rows(folder ? ([{ id: folder.id }] as T[]) : ([] as T[]));
    }
    if (sql.includes("INSERT INTO project_folders")) {
      const folder = {
        id: `folder-${this.folders.length + 1}`,
        parent_folder_id: (params[1] as string | null) ?? null,
        name: String(params[2]),
        deleted_at: null,
      };
      this.folders.push(folder);
      return rows([{ id: folder.id }] as T[]);
    }
    if (sql.includes("FROM project_files") && sql.includes("parent_folder_id = $2")) {
      const found = this.files.find((file) => file.parent_folder_id === params[1] && file.deleted_at === null);
      return rows(found ? ([{ id: found.id }] as T[]) : ([] as T[]));
    }
    if (
      sql.includes("FROM project_files pf") &&
      sql.includes("JOIN project_file_versions pfv") &&
      sql.includes("pfv.checksum_sha256 = $2")
    ) {
      const checksum = String(params[1]);
      const sourcePath = String(params[2]);
      const match = this.files.find((file) => {
        const current = this.versions.find((version) => version.id === file.current_version_id);
        return current?.checksum_sha256 === checksum && file.metadata.source_path === sourcePath;
      });
      return rows(match ? ([{ id: match.id }] as T[]) : ([] as T[]));
    }
    if (sql.includes("FROM project_files pf") && sql.includes("unnest($3::text[])")) {
      // The legacy flat-form lookup: live root rows named the path or a tail of
      // it, or stamped with the path.
      const stamp = String(params[1]);
      const names = new Set((params[2] as string[]).map((name) => name.toLowerCase()));
      const matches = this.files.filter(
        (file) =>
          file.parent_folder_id === null &&
          file.deleted_at === null &&
          (names.has(file.name.toLowerCase()) || file.metadata.source_path === stamp),
      );
      return rows(
        matches.map((found) => {
          const current = this.versions.find((version) => version.id === found.current_version_id);
          return {
            id: found.id,
            current_version_id: found.current_version_id,
            current_version_number: current?.version_number ?? null,
            deleted_at: found.deleted_at,
            metadata: found.metadata,
            mime_type: null,
            name: found.name,
            upload_status: found.upload_status ?? "active",
            purpose: found.purpose ?? null,
            current_storage_path: current?.storage_path ?? null,
          };
        }) as T[],
      );
    }
    if (sql.includes("FROM project_files") && sql.includes("lower(pf.name) = lower($2)")) {
      const name = String(params[1]);
      const parentFolderId = (params[2] as string | null) ?? null;
      const matches = this.files.filter(
        (file) => file.name.toLowerCase() === name.toLowerCase() && file.parent_folder_id === parentFolderId,
      );
      const found = sql.includes("ORDER BY pf.deleted_at NULLS FIRST")
        ? (matches.find((file) => file.deleted_at === null) ?? matches[0])
        : matches[0];
      if (!found) return rows([] as T[]);
      const current = this.versions.find((version) => version.id === found.current_version_id);
      return rows([
        {
          id: found.id,
          current_version_id: found.current_version_id,
          current_version_number: current?.version_number ?? null,
          deleted_at: found.deleted_at,
          metadata: found.metadata,
          mime_type: null,
          name: found.name,
          upload_status: found.upload_status ?? "active",
          purpose: found.purpose ?? null,
          current_storage_path: current?.storage_path ?? null,
        },
      ] as T[]);
    }
    if (sql.includes("SELECT id FROM project_files WHERE id = $1 FOR UPDATE")) {
      const file = this.files.find((candidate) => candidate.id === params[0]);
      if (file && this.deleteOnNextProjectFileLock === file.id) {
        file.deleted_at = new Date().toISOString();
        file.metadata[WORKSPACE_DELETE_AUTHORITY_METADATA_KEY] = WORKSPACE_DELETE_AUTHORITY.user;
        this.deleteOnNextProjectFileLock = null;
      }
      return rows([{ id: String(params[0]) }] as T[]);
    }
    if (sql.includes("FROM project_files pf") && sql.includes("FOR UPDATE")) {
      const found = this.files.find((file) => file.id === params[0]);
      if (!found) return rows([] as T[]);
      const current = this.versions.find((version) => version.id === found.current_version_id);
      return rows([
        {
          ...found,
          project_id: FakePool.projectId,
          current_storage_path: current?.storage_path ?? null,
          current_size_bytes: current?.size_bytes ?? null,
          current_checksum_sha256: current?.checksum_sha256 ?? null,
          mime_type: "text/html",
        },
      ] as T[]);
    }
    if (sql.includes("current_storage_path") && sql.includes("WHERE pf.id = $1")) {
      const found = this.files.find((file) => file.id === params[0]);
      if (!found) return rows([] as T[]);
      const current = this.versions.find((version) => version.id === found.current_version_id);
      return rows([
        {
          metadata: found.metadata,
          deleted_at: found.deleted_at,
          current_version_id: found.current_version_id,
          current_version_number: current?.version_number ?? null,
          mime_type: null,
          name: found.name,
          upload_status: found.upload_status ?? "active",
          purpose: found.purpose ?? null,
          current_storage_path: current?.storage_path ?? null,
        },
      ] as T[]);
    }
    if (sql.includes("SELECT COALESCE(MAX(version_number), 0) + 1 AS next_version")) {
      const fileId = String(params[0]);
      const max = Math.max(
        0,
        ...this.versions.filter((version) => version.file_id === fileId).map((version) => version.version_number),
      );
      return rows([{ next_version: max + 1 }] as T[]);
    }
    if (sql.includes("INSERT INTO project_files")) {
      this.files.push({
        id: String(params[0]),
        name: String(params[2]),
        storage_path: String(params[4]),
        current_version_id: null,
        parent_folder_id: (params[7] as string | null) ?? null,
        deleted_at: null,
        metadata: JSON.parse(String(params[6])) as Record<string, string>,
        upload_status: "active",
        purpose: null,
      });
      return rows([] as T[]);
    }
    if (sql.includes("INSERT INTO project_file_versions")) {
      this.versions.push({
        id: String(params[0]),
        file_id: String(params[1]),
        version_number: Number(params[2]),
        storage_path: String(params[3]),
        size_bytes: Number(params[4]),
        checksum_sha256: String(params[5]),
      });
      return rows([] as T[]);
    }
    if (sql.includes("UPDATE project_files SET storage_path")) {
      const file = this.files.find((candidate) => candidate.id === params[0]);
      if (file) {
        file.storage_path = String(params[1]);
        file.current_version_id = String(params[3]);
        file.metadata = JSON.parse(String(params[4])) as Record<string, string>;
      }
      return rows([] as T[]);
    }
    if (sql.includes("UPDATE project_files SET metadata")) {
      const file = this.files.find((candidate) => candidate.id === params[0]);
      if (file) file.metadata = JSON.parse(String(params[1])) as Record<string, string>;
      return rows([] as T[]);
    }
    if (sql.includes("lower(name) = lower($4)")) {
      const collision = this.files.find(
        (candidate) =>
          candidate.deleted_at === null &&
          candidate.id !== params[1] &&
          candidate.parent_folder_id === ((params[2] as string | null) ?? null) &&
          candidate.name.toLowerCase() === String(params[3]).toLowerCase(),
      );
      return rows(collision ? ([{ id: collision.id }] as T[]) : ([] as T[]));
    }
    if (sql.includes("SET deleted_at = NULL") && sql.includes("metadata = metadata - $2")) {
      const file = this.files.find((candidate) => candidate.id === params[0]);
      if (file) {
        file.deleted_at = null;
        delete file.metadata[String(params[1])];
      }
      return rows([] as T[]);
    }
    if (sql.includes("SET deleted_at = NULL") && sql.includes("metadata = metadata - $3")) {
      const file = this.files.find((candidate) => candidate.id === params[0]);
      if (file) {
        file.deleted_at = null;
        delete file.metadata[String(params[2])];
      }
      return rows(file ? ([file] as T[]) : ([] as T[]));
    }
    if (sql.includes("metadata ->> 'source_path' = ANY($3::text[])") && sql.includes("FOR UPDATE")) {
      const deletedPaths = new Set((params[2] as string[]) ?? []);
      const ownedSourceKinds = new Set((params[1] as string[]) ?? []);
      const ownerTaskId = typeof params[3] === "string" ? params[3] : null;
      return rows(
        this.files
          .filter(
            (file) =>
              file.deleted_at === null &&
              ownedSourceKinds.has(file.metadata.source_kind ?? "") &&
              deletedPaths.has(file.metadata.source_path ?? "") &&
              (ownerTaskId === null || file.metadata.task_id === ownerTaskId),
          )
          .map((file) => ({ id: file.id, source_path: file.metadata.source_path })) as T[],
      );
    }
    if (sql.includes("metadata = metadata || jsonb_build_object")) {
      const requiresActiveRow = sql.includes("SET deleted_at = NOW()");
      const file = this.files.find(
        (candidate) =>
          candidate.id === params[0] &&
          params[1] === FakePool.projectId &&
          (!requiresActiveRow || candidate.deleted_at === null),
      );
      if (file) {
        file.deleted_at ??= new Date().toISOString();
        file.metadata[String(params[2])] = String(params[3]);
      }
      return rows(file && sql.includes("RETURNING id") ? ([{ id: file.id }] as T[]) : ([] as T[]));
    }
    if (sql.includes("INSERT INTO project_activity_events")) return rows([] as T[]);
    if (sql.includes("metadata ->> 'source_path' AS source_path")) {
      const sourceKinds = new Set(Array.isArray(params[1]) ? (params[1] as string[]) : []);
      return rows(
        this.files
          .filter(
            (file) =>
              file.deleted_at === null && (sourceKinds.size === 0 || sourceKinds.has(file.metadata.source_kind ?? "")),
          )
          .map((file) => ({ id: file.id, source_path: file.metadata.source_path })) as T[],
      );
    }
    if (sql.includes("SET deleted_at = NOW()")) {
      const file = this.files.find(
        (candidate) => candidate.id === params[0] && params[1] === FakePool.projectId && candidate.deleted_at === null,
      );
      if (file) {
        file.deleted_at = new Date().toISOString();
        if (typeof params[2] === "string" && typeof params[3] === "string") {
          file.metadata[params[2]] = params[3];
        }
      }
      const returned = file && sql.includes("RETURNING id") ? ([{ id: file.id }] as T[]) : ([] as T[]);
      return rows(returned);
    }
    // No free-subdomain site yet, so no folder site to republish: the page
    // candidates below decide the publish, as these tests expect.
    if (sql.includes("FROM site_domains sd")) return rows([] as T[]);
    throw new Error(`unexpected SQL: ${sql}`);
  }
}

function rows<T>(rows: T[]): { rows: T[]; rowCount: number } {
  return { rows, rowCount: rows.length };
}

class MemoryStorage implements StorageDriver {
  readonly kind = "local" as const;
  puts: Array<{ key: string; contentType: string; sizeBytes: number }> = [];
  private readonly contents = new Map<string, Uint8Array>();

  contentsText(): string {
    return [...this.contents.values()].map((bytes) => new TextDecoder().decode(bytes)).join("\n");
  }

  async put(key: string, stream: ReadableStream, opts: PutOptions): Promise<PutResult> {
    this.puts.push({ key, contentType: opts.contentType, sizeBytes: opts.sizeBytes });
    this.contents.set(key, new Uint8Array(await new Response(stream).arrayBuffer()));
    return { etag: `etag:${key}` };
  }
  async getStream(key: string, _range?: Range): Promise<ReadableStream> {
    const bytes = this.contents.get(key);
    if (!bytes) throw new Error(`missing memory storage key: ${key}`);
    const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const stream = new Response(body).body;
    if (!stream) throw new Error(`missing memory storage stream: ${key}`);
    return stream;
  }
  async head(_key: string): Promise<HeadResult | null> {
    return null;
  }
  async delete(_key: string): Promise<void> {}
  async copy(_srcKey: string, _dstKey: string): Promise<void> {}
}

function fakeProjectEventBus(publish: ProjectEventBus["publish"]): ProjectEventBus {
  return {
    publish,
    async subscribe() {},
    async unsubscribe() {},
    async shutdown() {},
  };
}
