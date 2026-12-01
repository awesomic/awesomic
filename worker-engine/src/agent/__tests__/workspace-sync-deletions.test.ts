import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import type { HeadResult, PutOptions, PutResult, Range, StorageDriver } from "@/storage/driver.ts";
import { DIRECTORY_OPEN_FLAGS } from "../directory-fd.ts";
import { PROJECT_FILE_UPLOADS_WORKSPACE_BUCKET } from "../workspace-seed-paths.ts";
import { restoreUnownedTouchedWorkspaceFiles, softDeleteMissingWorkspaceSyncFiles } from "../workspace-sync-deletions";

function deletionPool(updateRows: Array<{ id: string }>): PgPool {
  return {
    connect: async () => ({
      query: async (sql: string) => {
        if (sql.includes("SELECT id, metadata ->> 'source_path'")) {
          return { rows: [{ id: "file-1", source_path: "deleted.html" }] };
        }
        if (sql.includes("UPDATE project_files")) return { rows: updateRows };
        return { rows: [] };
      },
      release: () => undefined,
    }),
  } as unknown as PgPool;
}

describe("workspace sync committed tombstones", () => {
  test("publishes only paths whose locked update committed", async () => {
    await expect(
      softDeleteMissingWorkspaceSyncFiles(deletionPool([{ id: "file-1" }]), "project-1", new Set(), () => true),
    ).resolves.toEqual(["deleted.html"]);

    await expect(
      softDeleteMissingWorkspaceSyncFiles(deletionPool([]), "project-1", new Set(), () => true),
    ).resolves.toEqual([]);
  });

  test("restores a user-uploaded file from its verified durable version without tombstoning the row", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-unowned-delete-"));
    const bytes = new TextEncoder().encode("user upload");
    const checksum = createHash("sha256").update(bytes).digest("hex");
    const statements: string[] = [];
    const pool = {
      connect: async () => ({
        query: async (sql: string) => {
          statements.push(sql);
          if (sql.includes("FROM project_files pf")) {
            return {
              rows: [
                {
                  id: "11111111-1111-4111-8111-111111111111",
                  kind: "file",
                  name: "upload.txt",
                  source_path: "upload.txt",
                  workspace_model_enabled: true,
                  storage_path: "files/upload.txt",
                  size_bytes: bytes.byteLength,
                  checksum_sha256: checksum,
                  mime_type: "text/plain",
                },
              ],
            };
          }
          return { rows: [] };
        },
        release: () => undefined,
      }),
    } as unknown as PgPool;
    const storage = new MemoryStorage(new Map([["files/upload.txt", bytes]]));

    try {
      await using rootFd = await open(root, DIRECTORY_OPEN_FLAGS);
      const result = await restoreUnownedTouchedWorkspaceFiles(
        pool,
        "project-1",
        new Set(["upload.txt"]),
        rootFd.fd,
        storage,
        () => true,
      );

      expect(result).toEqual({
        confirmationRequiredPaths: ["upload.txt"],
        restoredPaths: ["upload.txt"],
        skippedNeverProjectedPaths: [],
      });
      expect(await readFile(join(root, "upload.txt"), "utf8")).toBe("user upload");
      expect(statements.some((sql) => /UPDATE\s+project_files/i.test(sql))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("fails loudly when a deleted non-chat-attachment upload has no verified current version", async () => {
    // Legacy-projected / non-chat-attachment candidates carry no deferred-
    // projection window, so a missing durable version here is a genuine
    // integrity problem (#1579) — the throw is unconditional and must never
    // be softened into a skip-warn the way the chat-attachment case below is.
    const root = await mkdtemp(join(tmpdir(), "workspace-unowned-delete-missing-version-"));
    const statements: string[] = [];
    const pool = {
      connect: async () => ({
        query: async (sql: string) => {
          statements.push(sql);
          if (sql.includes("FROM project_files pf")) {
            return {
              rows: [
                {
                  id: "22222222-2222-4222-8222-222222222222",
                  kind: "file",
                  name: "orphaned-upload.txt",
                  purpose: null,
                  source_path: "orphaned-upload.txt",
                  workspace_model_enabled: true,
                  chat_attachment_durability: "version_missing",
                  upload_status: "active",
                  storage_path: null,
                  size_bytes: null,
                  checksum_sha256: null,
                },
              ],
            };
          }
          return { rows: [] };
        },
        release: () => undefined,
      }),
    } as unknown as PgPool;

    try {
      await using rootFd = await open(root, DIRECTORY_OPEN_FLAGS);
      await expect(
        restoreUnownedTouchedWorkspaceFiles(
          pool,
          "project-1",
          new Set(["orphaned-upload.txt"]),
          rootFd.fd,
          new MemoryStorage(new Map()),
          () => true,
        ),
      ).rejects.toThrow("User-uploaded workspace file has no verified durable version: orphaned-upload.txt");
      expect(statements.find((sql) => sql.includes("FROM project_files pf"))).toContain(
        "LEFT JOIN project_file_versions",
      );
      expect(statements.some((sql) => sql === "ROLLBACK")).toBe(true);
      expect(statements.some((sql) => /UPDATE\s+project_files/i.test(sql))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("still fails loudly for an active chat-attachment whose durable version is corrupt (#1579 contract)", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-unowned-delete-active-corrupt-"));
    const statements: string[] = [];
    const pool = {
      connect: async () => ({
        query: async (sql: string) => {
          statements.push(sql);
          if (sql.includes("FROM project_files pf")) {
            return {
              rows: [
                {
                  id: "44444444-4444-4444-8444-444444444444",
                  kind: "file",
                  name: "corrupt.png",
                  purpose: "chat_attachment",
                  source_path: "corrupt.png",
                  workspace_model_enabled: true,
                  chat_attachment_durability: "durable",
                  upload_status: "active",
                  storage_path: "files/corrupt.png",
                  size_bytes: 10,
                  checksum_sha256: null,
                },
              ],
            };
          }
          return { rows: [] };
        },
        release: () => undefined,
      }),
    } as unknown as PgPool;

    try {
      await using rootFd = await open(root, DIRECTORY_OPEN_FLAGS);
      await expect(
        restoreUnownedTouchedWorkspaceFiles(
          pool,
          "project-1",
          new Set(["corrupt.png"]),
          rootFd.fd,
          new MemoryStorage(new Map()),
          () => true,
        ),
      ).rejects.toThrow("User-uploaded workspace file has no verified durable version: corrupt.png");
      expect(statements.some((sql) => sql === "ROLLBACK")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("skips a never-projected chat-attachment upload instead of restoring it or throwing", async () => {
    // #2209 / SOMIC-PROD-3F/3P: a chat attachment stamps metadata.source_path
    // at upload-init but only gets current_version_id/upload_status='active'
    // when its owning turn projects it. A complete-project scan that lands
    // before that projection must not restore-or-throw; it reports the row as
    // skipped and leaves it alone.
    const root = await mkdtemp(join(tmpdir(), "workspace-unowned-delete-never-projected-"));
    const statements: string[] = [];
    const pool = neverProjectedAttachmentPool(statements);

    try {
      await using rootFd = await open(root, DIRECTORY_OPEN_FLAGS);
      const result = await restoreUnownedTouchedWorkspaceFiles(
        pool,
        "project-1",
        new Set(["awesomic-2025-new.webflow.zip"]),
        rootFd.fd,
        new MemoryStorage(new Map()),
        () => true,
      );

      expect(result).toEqual({
        confirmationRequiredPaths: [],
        restoredPaths: [],
        skippedNeverProjectedPaths: ["awesomic-2025-new.webflow.zip"],
      });
      expect(statements.some((sql) => sql === "COMMIT")).toBe(true);
      expect(statements.some((sql) => sql === "ROLLBACK")).toBe(false);
      expect(statements.some((sql) => /UPDATE\s+project_files/i.test(sql))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("still throws for an active chat attachment whose project_file_versions row was deleted", async () => {
    // `project_files.current_version_id` is ON DELETE SET NULL, so a chat
    // attachment that WAS durably projected and later lost its version row
    // lands with a NULL version while `upload_status` stays 'active'. That
    // shape is a real durable-less user file — the #1579 fail-loud contract —
    // and must never be mistaken for an upload that was never projected.
    const root = await mkdtemp(join(tmpdir(), "workspace-unowned-delete-version-deleted-"));
    const statements: string[] = [];
    const pool = {
      connect: async () => ({
        query: async (sql: string) => {
          statements.push(sql);
          if (sql.includes("FROM project_files pf")) {
            return {
              rows: [
                {
                  id: "66666666-6666-4666-8666-666666666666",
                  kind: "file",
                  name: "brief.pdf",
                  purpose: "chat_attachment",
                  source_path: "brief.pdf",
                  workspace_model_enabled: true,
                  // upload_status='active' + no version row: the LEFT JOIN
                  // yields NULL storage/size/checksum exactly like production.
                  chat_attachment_durability: "version_missing",
                  upload_status: "active",
                  storage_path: null,
                  size_bytes: null,
                  checksum_sha256: null,
                },
              ],
            };
          }
          return { rows: [] };
        },
        release: () => undefined,
      }),
    } as unknown as PgPool;

    try {
      await using rootFd = await open(root, DIRECTORY_OPEN_FLAGS);
      await expect(
        restoreUnownedTouchedWorkspaceFiles(
          pool,
          "project-1",
          new Set(["brief.pdf"]),
          rootFd.fd,
          new MemoryStorage(new Map()),
          () => true,
        ),
      ).rejects.toThrow("User-uploaded workspace file has no verified durable version: brief.pdf");
      expect(statements.some((sql) => sql === "ROLLBACK")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("still restores a genuinely durable chat attachment the agent deleted", async () => {
    // The skip branch is scoped to chat attachments, so the ordinary
    // durable-attachment restore has to be proven inside that same branch —
    // a durable row must come back byte-for-byte, exactly as before #2209.
    const root = await mkdtemp(join(tmpdir(), "workspace-unowned-delete-durable-attachment-"));
    const bytes = new TextEncoder().encode("durable chat attachment");
    const checksum = createHash("sha256").update(bytes).digest("hex");
    const statements: string[] = [];
    const pool = {
      connect: async () => ({
        query: async (sql: string) => {
          statements.push(sql);
          if (sql.includes("FROM project_files pf")) {
            return {
              rows: [
                {
                  id: "77777777-7777-4777-8777-777777777777",
                  kind: "file",
                  name: "logo.png",
                  purpose: "chat_attachment",
                  source_path: "logo.png",
                  workspace_model_enabled: true,
                  chat_attachment_durability: "durable",
                  upload_status: "active",
                  storage_path: "files/logo.png",
                  size_bytes: bytes.byteLength,
                  checksum_sha256: checksum,
                },
              ],
            };
          }
          return { rows: [] };
        },
        release: () => undefined,
      }),
    } as unknown as PgPool;

    try {
      await using rootFd = await open(root, DIRECTORY_OPEN_FLAGS);
      const result = await restoreUnownedTouchedWorkspaceFiles(
        pool,
        "project-1",
        new Set(["logo.png"]),
        rootFd.fd,
        new MemoryStorage(new Map([["files/logo.png", bytes]])),
        () => true,
      );

      expect(result).toEqual({
        confirmationRequiredPaths: ["logo.png"],
        restoredPaths: ["logo.png"],
        skippedNeverProjectedPaths: [],
      });
      expect(await readFile(join(root, "logo.png"), "utf8")).toBe("durable chat attachment");
      // A chat attachment restore re-stamps source_kind so a later sweep can
      // see the row as workspace-sync owned.
      expect(statements.some((sql) => /UPDATE\s+project_files/i.test(sql))).toBe(true);
      expect(statements.some((sql) => sql === "COMMIT")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("restores a legacy projected upload by its real references/project-files path", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-legacy-upload-delete-"));
    const fileId = "33333333-3333-4333-8333-333333333333";
    const workspacePath = `${PROJECT_FILE_UPLOADS_WORKSPACE_BUCKET}/${fileId}/upload.txt`;
    const bytes = new TextEncoder().encode("legacy upload");
    const checksum = createHash("sha256").update(bytes).digest("hex");
    const pool = {
      connect: async () => ({
        query: async (sql: string, params?: unknown[]) => {
          if (sql.includes("FROM project_files pf")) {
            expect(params?.[3]).toEqual([fileId]);
            return {
              rows: [
                {
                  id: fileId,
                  kind: "file",
                  name: "upload.txt",
                  source_path: "upload.txt",
                  workspace_model_enabled: false,
                  storage_path: "files/upload.txt",
                  size_bytes: bytes.byteLength,
                  checksum_sha256: checksum,
                },
              ],
            };
          }
          return { rows: [] };
        },
        release: () => undefined,
      }),
    } as unknown as PgPool;

    try {
      await using rootFd = await open(root, DIRECTORY_OPEN_FLAGS);
      const result = await restoreUnownedTouchedWorkspaceFiles(
        pool,
        "project-1",
        new Set([workspacePath]),
        rootFd.fd,
        new MemoryStorage(new Map([["files/upload.txt", bytes]])),
        () => true,
      );

      expect(result).toEqual({
        confirmationRequiredPaths: [workspacePath],
        restoredPaths: [workspacePath],
        skippedNeverProjectedPaths: [],
      });
      expect(await readFile(join(root, workspacePath), "utf8")).toBe("legacy upload");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function neverProjectedAttachmentPool(statements: string[]): PgPool {
  return {
    connect: async () => ({
      query: async (sql: string) => {
        statements.push(sql);
        if (sql.includes("FROM project_files pf")) {
          return {
            rows: [
              {
                id: "55555555-5555-4555-8555-555555555555",
                kind: "file",
                name: "awesomic-2025-new.webflow.zip",
                purpose: "chat_attachment",
                source_path: "awesomic-2025-new.webflow.zip",
                workspace_model_enabled: true,
                chat_attachment_durability: "never_projected",
                upload_status: "pending",
                storage_path: null,
                size_bytes: null,
                checksum_sha256: null,
              },
            ],
          };
        }
        return { rows: [] };
      },
      release: () => undefined,
    }),
  } as unknown as PgPool;
}

class MemoryStorage implements StorageDriver {
  readonly kind = "local" as const;
  constructor(private readonly files: Map<string, Uint8Array>) {}
  async put(_key: string, _data: ReadableStream<Uint8Array>, _options: PutOptions): Promise<PutResult> {
    throw new Error("unused");
  }
  async getStream(key: string, _range?: Range): Promise<ReadableStream<Uint8Array>> {
    const bytes = this.files.get(key);
    if (!bytes) throw new Error("missing storage key");
    return new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
  }
  async head(_key: string): Promise<HeadResult | null> {
    return null;
  }
  async delete(_key: string): Promise<void> {}
  async copy(_srcKey: string, _dstKey: string): Promise<void> {
    throw new Error("unused");
  }
}
