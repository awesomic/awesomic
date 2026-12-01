import { afterEach, describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import type { HeadResult, PutOptions, PutResult, Range, StorageDriver } from "@/storage/driver.ts";
import { loadWorkspaceProjectFilesProjection } from "../../workspace-rollout/workspace-project-files-projection.ts";
import { shouldSyncWorkspaceFile, syncWorkspaceToProjectFiles, type WorkspaceSyncInput } from "../workspace-sync.ts";

const TASK_ID = "11111111-1111-4111-8111-111111111111";
const TEAM_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const SESSION_ID = "44444444-4444-4444-8444-444444444444";

interface FileRow {
  id: string;
  name: string;
  storage_path: string;
  current_version_id: string | null;
  parent_folder_id: string | null;
  deleted_at: string | null;
  metadata: Record<string, string>;
  upload_status: "active" | "pending";
  purpose: string | null;
}

interface VersionRow {
  id: string;
  file_id: string;
  version_number: number;
  storage_path: string;
  size_bytes: number;
  checksum_sha256: string;
}

/**
 * Local SQL-shaped projection double. Existing sync suites own the fuller
 * integration contract; this one keeps matrix rows deterministic and zero-spend.
 */
class MatrixPool {
  files: FileRow[] = [];
  folders: Array<{ id: string; parent_folder_id: string | null; name: string; deleted_at: string | null }> = [];
  versions: VersionRow[] = [];
  private readonly providerOptions: Record<string, unknown> = {};

  async query<T>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    return this.handle<T>(sql, params);
  }

  async connect(): Promise<{
    query: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[]; rowCount: number }>;
    release: () => void;
  }> {
    return { query: (sql, params = []) => this.handle(sql, params), release: () => undefined };
  }

  private async handle<T>(sql: string, params: unknown[]): Promise<{ rows: T[]; rowCount: number }> {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return rows<T>([]);
    if (sql === "SELECT set_config($1, 'on', true)") return rows<T>([]);
    if (sql.includes("JOIN agent_sessions AS candidate"))
      return rows([{ provider_options: this.providerOptions }] as T[]);
    if (sql.includes("SELECT id, team_id, project_id") && sql.includes("FROM tasks")) {
      return rows([{ id: String(params[0]), team_id: TEAM_ID, project_id: PROJECT_ID, created_by: "user" }] as T[]);
    }
    if (sql.includes("SELECT id FROM tasks") && sql.includes("FOR UPDATE"))
      return rows([{ id: String(params[0]) }] as T[]);
    if (sql.includes("SELECT id FROM tasks") && sql.includes("project_id = $2"))
      return rows([{ id: String(params[0]) }] as T[]);
    if (sql.includes("FROM agent_sessions") && sql.includes("FOR UPDATE")) {
      return rows([{ id: String(params[0]), provider_options: this.providerOptions }] as T[]);
    }
    if (sql.includes("UPDATE agent_sessions") && sql.includes("jsonb_set")) {
      this.providerOptions[String(params[1])] = JSON.parse(String(params[2]));
      return rows([{ provider_options: this.providerOptions }] as T[]);
    }
    if (sql.includes("FROM projects") && sql.includes("FOR KEY SHARE")) return rows([{ id: PROJECT_ID }] as T[]);
    if (sql.includes("pg_advisory_xact_lock")) return rows([] as T[]);
    if (sql.includes("FROM project_folders") && sql.includes("lower(name) = lower($3)")) {
      const found = this.folders.find(
        (folder) =>
          folder.parent_folder_id === (params[1] ?? null) &&
          folder.name.toLowerCase() === String(params[2]).toLowerCase() &&
          !folder.deleted_at,
      );
      return rows(found ? ([{ id: found.id }] as T[]) : ([] as T[]));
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
    if (sql.includes("SELECT deleted_at FROM project_folders")) {
      const folder = this.folders.find((candidate) => candidate.id === params[0]);
      return rows(folder ? ([{ deleted_at: folder.deleted_at }] as T[]) : ([] as T[]));
    }
    if (sql.includes("FROM project_folders") && sql.includes("parent_folder_id = $2")) {
      const folder = this.folders.find(
        (candidate) => candidate.parent_folder_id === params[1] && !candidate.deleted_at,
      );
      return rows(folder ? ([{ id: folder.id }] as T[]) : ([] as T[]));
    }
    if (sql.includes("UPDATE project_folders") && sql.includes("SET deleted_at = NOW()")) {
      const folder = this.folders.find((candidate) => candidate.id === params[0] && !candidate.deleted_at);
      if (folder) folder.deleted_at = new Date().toISOString();
      return rows(folder ? ([{ id: folder.id }] as T[]) : ([] as T[]));
    }
    if (sql.includes("FROM project_files") && sql.includes("parent_folder_id = $2")) {
      const file = this.files.find((candidate) => candidate.parent_folder_id === params[1] && !candidate.deleted_at);
      return rows(file ? ([{ id: file.id }] as T[]) : ([] as T[]));
    }
    if (sql.includes("JOIN project_file_versions pfv") && sql.includes("pfv.checksum_sha256 = $2")) {
      const file = this.files.find((candidate) => {
        const version = this.versions.find((item) => item.id === candidate.current_version_id);
        return (
          !candidate.deleted_at &&
          version?.checksum_sha256 === String(params[1]) &&
          candidate.metadata.source_path === String(params[2])
        );
      });
      return rows(file ? ([{ id: file.id }] as T[]) : ([] as T[]));
    }
    if (sql.includes("FROM project_files pf") && sql.includes("unnest($3::text[])")) {
      // The legacy flat-form lookup: live root rows named the path or a tail of
      // it, or stamped with the path.
      const names = new Set((params[2] as string[]).map((name) => name.toLowerCase()));
      const matches = this.files.filter(
        (candidate) =>
          candidate.parent_folder_id === null &&
          !candidate.deleted_at &&
          (names.has(candidate.name.toLowerCase()) || candidate.metadata.source_path === String(params[1])),
      );
      return rows(
        matches.map((file) => {
          const version = this.versions.find((item) => item.id === file.current_version_id);
          return {
            ...file,
            current_version_number: version?.version_number ?? null,
            current_storage_path: version?.storage_path ?? null,
            mime_type: "text/plain",
          };
        }) as T[],
      );
    }
    if (sql.includes("FROM project_files") && sql.includes("lower(pf.name) = lower($2)")) {
      const matches = this.files.filter(
        (candidate) =>
          candidate.name.toLowerCase() === String(params[1]).toLowerCase() &&
          candidate.parent_folder_id === (params[2] ?? null),
      );
      const file = matches.find((candidate) => !candidate.deleted_at) ?? matches[0];
      if (!file) return rows<T>([]);
      const version = this.versions.find((item) => item.id === file.current_version_id);
      return rows([
        {
          ...file,
          current_version_number: version?.version_number ?? null,
          current_storage_path: version?.storage_path ?? null,
          mime_type: "text/plain",
          upload_status: file.upload_status,
          purpose: file.purpose,
        },
      ] as T[]);
    }
    if (sql.includes("SELECT id FROM project_files WHERE id = $1 FOR UPDATE"))
      return rows([{ id: String(params[0]) }] as T[]);
    if (sql.includes("current_storage_path") && sql.includes("WHERE pf.id = $1")) {
      const file = this.files.find((candidate) => candidate.id === params[0]);
      const version = this.versions.find((item) => item.id === file?.current_version_id);
      return rows(
        file
          ? ([
              {
                metadata: file.metadata,
                deleted_at: file.deleted_at,
                current_version_id: file.current_version_id,
                current_version_number: version?.version_number ?? null,
                current_storage_path: version?.storage_path ?? null,
                mime_type: "text/plain",
                name: file.name,
                upload_status: file.upload_status,
                purpose: file.purpose,
              },
            ] as T[])
          : ([] as T[]),
      );
    }
    if (sql.includes("SELECT COALESCE(MAX(version_number)")) {
      const versions = this.versions.filter((version) => version.file_id === params[0]);
      return rows([{ next_version: Math.max(0, ...versions.map((version) => version.version_number)) + 1 }] as T[]);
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
      return rows<T>([]);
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
      return rows<T>([]);
    }
    if (sql.includes("UPDATE project_files SET storage_path")) {
      const file = this.files.find((candidate) => candidate.id === params[0]);
      if (file) {
        file.storage_path = String(params[1]);
        file.current_version_id = String(params[3]);
        file.metadata = JSON.parse(String(params[4])) as Record<string, string>;
      }
      return rows<T>([]);
    }
    if (sql.includes("UPDATE project_files SET metadata")) {
      const file = this.files.find((candidate) => candidate.id === params[0]);
      if (file) file.metadata = JSON.parse(String(params[1])) as Record<string, string>;
      return rows<T>([]);
    }
    if (sql.includes("SET deleted_at = NULL") && sql.includes("metadata = metadata - $2")) {
      const file = this.files.find((candidate) => candidate.id === params[0]);
      if (file) file.deleted_at = null;
      return rows<T>([]);
    }
    if (sql.includes("metadata ->> 'source_path' = ANY($3::text[])") && sql.includes("FOR UPDATE")) {
      const allowedSourceKinds = new Set((params[1] as string[] | undefined) ?? []);
      const paths = new Set(params[2] as string[]);
      const ownerTaskId = (params[3] as string | null | undefined) ?? null;
      return rows(
        this.files
          .filter(
            (file) =>
              !file.deleted_at &&
              allowedSourceKinds.has(file.metadata.source_kind ?? "") &&
              paths.has(file.metadata.source_path ?? "") &&
              (ownerTaskId === null || file.metadata.task_id === ownerTaskId),
          )
          .map((file) => ({ id: file.id, source_path: file.metadata.source_path })) as T[],
      );
    }
    if (sql.includes("metadata = metadata || jsonb_build_object") || sql.includes("SET deleted_at = NOW()")) {
      const file = this.files.find((candidate) => candidate.id === params[0] && !candidate.deleted_at);
      if (file) file.deleted_at = new Date().toISOString();
      return rows(file && sql.includes("RETURNING id") ? ([{ id: file.id }] as T[]) : ([] as T[]));
    }
    if (sql.includes("metadata ->> 'source_path' AS source_path")) {
      const allowedSourceKinds = new Set((params[1] as string[] | undefined) ?? []);
      const candidatePaths = new Set((params[2] as string[] | undefined) ?? []);
      const ownerTaskId = (params[3] as string | null | undefined) ?? null;
      return rows(
        this.files
          .filter(
            (file) =>
              !file.deleted_at &&
              (!sql.includes("metadata ->> 'source_kind' = ANY($2::text[])") ||
                allowedSourceKinds.has(file.metadata.source_kind ?? "")) &&
              (!sql.includes("metadata ->> 'source_path' = ANY($3::text[])") ||
                candidatePaths.has(file.metadata.source_path ?? "")) &&
              (!sql.includes("$4::uuid IS NULL") || ownerTaskId === null || file.metadata.task_id === ownerTaskId),
          )
          .map((file) => ({ id: file.id, source_path: file.metadata.source_path })) as T[],
      );
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
}

function rows<T>(selected: T[]): { rows: T[]; rowCount: number } {
  return { rows: selected, rowCount: selected.length };
}

class MemoryStorage implements StorageDriver {
  readonly kind = "local" as const;
  private readonly contents = new Map<string, Uint8Array>();
  async put(key: string, stream: ReadableStream, _opts: PutOptions): Promise<PutResult> {
    this.contents.set(key, new Uint8Array(await new Response(stream).arrayBuffer()));
    return { etag: `etag:${key}` };
  }
  async getStream(key: string, _range?: Range): Promise<ReadableStream> {
    const bytes = this.contents.get(key);
    if (!bytes) throw new Error(`missing storage key: ${key}`);
    const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const stream = new Response(body).body;
    if (!stream) throw new Error("missing storage stream");
    return stream;
  }
  async head(_key: string): Promise<HeadResult | null> {
    return null;
  }
  async delete(_key: string): Promise<void> {}
  async copy(_srcKey: string, _dstKey: string): Promise<void> {}
}

interface MatrixContext {
  parent: string;
  root: string;
  pool: MatrixPool;
  storage: MemoryStorage;
}
const contexts: MatrixContext[] = [];

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(({ parent }) => rm(parent, { recursive: true, force: true })));
});

async function context(mode: "project" | "legacy" = "project"): Promise<MatrixContext> {
  const parent = await mkdtemp(join(tmpdir(), "workspace-sync-matrix-"));
  const root = mode === "project" ? join(parent, "projects", PROJECT_ID) : join(parent, TASK_ID);
  await mkdir(root, { recursive: true });
  const created = { parent, root, pool: new MatrixPool(), storage: new MemoryStorage() };
  contexts.push(created);
  return created;
}

async function write(ctx: MatrixContext, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(ctx.root, path)), { recursive: true });
  await writeFile(join(ctx.root, path), content, "utf8");
}
async function sync(ctx: MatrixContext, touchedFiles: NonNullable<WorkspaceSyncInput["touchedFiles"]>) {
  return syncWorkspaceToProjectFiles(ctx.pool as unknown as PgPool, {
    taskId: TASK_ID,
    sessionId: SESSION_ID,
    cwdPath: ctx.root,
    sourceKind: "agent_write",
    storage: ctx.storage,
    allowEmpty: false,
    touchedFiles,
  });
}

async function regularPaths(root: string): Promise<string[]> {
  const visit = async (relativePath = ""): Promise<string[]> => {
    const result: string[] = [];
    for (const entry of await readdir(join(root, relativePath), { withFileTypes: true })) {
      const path = relativePath ? `${relativePath}/${entry.name}` : entry.name;
      if (entry.isDirectory()) result.push(...(await visit(path)));
      else if (entry.isFile()) result.push(path);
    }
    return result;
  };
  return visit();
}

/** Shared invariant: every eligible disk file has one live durable row; only explicitly deleted paths tombstone. */
async function assertProjectionMatchesDisk(
  ctx: MatrixContext,
  tombstones: string[] = [],
  excludedDiskPaths: string[] = [],
): Promise<void> {
  const diskPaths = await regularPaths(ctx.root);
  const excluded = new Set(excludedDiskPaths);
  const expectedLive = diskPaths
    .filter(
      (path) =>
        !excluded.has(path) &&
        shouldSyncWorkspaceFile({ path, size: 1, mimeType: "text/plain" }, { allowEmpty: true }).ok,
    )
    .sort();
  const active = ctx.pool.files
    .filter((file) => !file.deleted_at)
    .map((file) => file.metadata.source_path)
    .sort();
  const deleted = ctx.pool.files
    .filter((file) => file.deleted_at)
    .map((file) => file.metadata.source_path)
    .sort();
  expect(active).toEqual(expectedLive);
  expect(deleted).toEqual([...tombstones].sort());
  expect(new Set(ctx.pool.files.map((file) => file.metadata.source_path)).size).toBe(ctx.pool.files.length);
}

interface MatrixCase {
  name: string;
  run: () => Promise<void>;
}

const MATRIX: MatrixCase[] = [
  {
    name: "create: plain file projects one durable row",
    run: async () => {
      const ctx = await context();
      await write(ctx, "notes/new.txt", "new");
      await sync(ctx, [{ path: "notes/new.txt", deleted: false }]);
      await assertProjectionMatchesDisk(ctx);
    },
  },
  {
    name: "copy: duplicate bytes remain distinct logical paths",
    run: async () => {
      const ctx = await context();
      await write(ctx, "assets/source.txt", "same");
      await mkdir(join(ctx.root, "copies"), { recursive: true });
      await copyFile(join(ctx.root, "assets/source.txt"), join(ctx.root, "copies/copy.txt"));
      await sync(ctx, [
        { path: "assets/source.txt", deleted: false },
        { path: "copies/copy.txt", deleted: false },
      ]);
      await assertProjectionMatchesDisk(ctx);
    },
  },
  {
    name: "move: source tombstones and destination projects exactly once",
    run: async () => {
      const ctx = await context();
      await write(ctx, "images/hero.txt", "hero");
      await sync(ctx, [{ path: "images/hero.txt", deleted: false }]);
      await mkdir(join(ctx.root, "archive"), { recursive: true });
      await rename(join(ctx.root, "images/hero.txt"), join(ctx.root, "archive/hero.txt"));
      const result = await sync(ctx, [
        { path: "images/hero.txt", deleted: true },
        { path: "archive/hero.txt", deleted: false },
      ]);
      expect(result.deletedPaths).toEqual(["images/hero.txt"]);
      await assertProjectionMatchesDisk(ctx, ["images/hero.txt"]);
    },
  },
  {
    name: "rename: same-folder rename is add plus tombstone",
    run: async () => {
      const ctx = await context();
      await write(ctx, "pages/old.txt", "same");
      await sync(ctx, [{ path: "pages/old.txt", deleted: false }]);
      await rename(join(ctx.root, "pages/old.txt"), join(ctx.root, "pages/new.txt"));
      await sync(ctx, [
        { path: "pages/old.txt", deleted: true },
        { path: "pages/new.txt", deleted: false },
      ]);
      await assertProjectionMatchesDisk(ctx, ["pages/old.txt"]);
    },
  },
  {
    name: "delete: fingerprint-after-delete tombstones only removed row",
    run: async () => {
      const ctx = await context();
      await write(ctx, "keep.txt", "keep");
      await write(ctx, "delete.txt", "delete");
      await sync(ctx, [
        { path: "keep.txt", deleted: false },
        { path: "delete.txt", deleted: false },
      ]);
      await unlink(join(ctx.root, "delete.txt"));
      const result = await sync(ctx, [{ path: "delete.txt", deleted: true }]);
      expect(result.deletedPaths).toEqual(["delete.txt"]);
      await assertProjectionMatchesDisk(ctx, ["delete.txt"]);
    },
  },
  {
    name: "durable-only row: missing workspace file still commits a tombstone",
    run: async () => {
      const ctx = await context();
      await write(ctx, "durable-only.txt", "durable");
      await sync(ctx, [{ path: "durable-only.txt", deleted: false }]);
      await unlink(join(ctx.root, "durable-only.txt"));
      const result = await sync(ctx, [{ path: "durable-only.txt", deleted: true }]);
      expect(result.deletedPaths).toEqual(["durable-only.txt"]);
      await assertProjectionMatchesDisk(ctx, ["durable-only.txt"]);
    },
  },
  {
    name: "task ownership: one chat cannot tombstone another chat's projected file",
    run: async () => {
      const ctx = await context("legacy");
      await write(ctx, "shared/other-chat.txt", "owned elsewhere");
      await sync(ctx, [{ path: "shared/other-chat.txt", deleted: false }]);
      const projected = ctx.pool.files[0];
      if (!projected) throw new Error("missing projected file");
      projected.metadata.task_id = "55555555-5555-4555-8555-555555555555";
      await unlink(join(ctx.root, "shared/other-chat.txt"));

      const result = await sync(ctx, [{ path: "shared/other-chat.txt", deleted: true }]);

      expect(result.deletedPaths).toEqual([]);
      expect(projected.deleted_at).toBeNull();
    },
  },
  {
    name: "reserved attachment: pending chat upload is not overwritten by workspace sync",
    run: async () => {
      const ctx = await context();
      await write(ctx, "pending.txt", "initial");
      await sync(ctx, [{ path: "pending.txt", deleted: false }]);
      const projected = ctx.pool.files[0];
      if (!projected) throw new Error("missing projected file");
      projected.upload_status = "pending";
      projected.purpose = "chat_attachment";
      const initialMetadata = { ...projected.metadata };
      const initialVersionCount = ctx.pool.versions.length;
      await write(ctx, "pending.txt", "changed while upload is pending");

      const result = await sync(ctx, [{ path: "pending.txt", deleted: false }]);

      expect(result.skipped.attachment_reserved).toBe(1);
      expect(projected.metadata).toEqual(initialMetadata);
      expect(ctx.pool.versions).toHaveLength(initialVersionCount);
    },
  },
  {
    name: "mkdir/rmdir: removed folder tombstones each contained projection",
    run: async () => {
      const ctx = await context();
      await write(ctx, "drafts/nested/a.txt", "a");
      await write(ctx, "drafts/nested/b.txt", "b");
      await sync(ctx, [
        { path: "drafts/nested/a.txt", deleted: false },
        { path: "drafts/nested/b.txt", deleted: false },
      ]);
      await rm(join(ctx.root, "drafts"), { recursive: true });
      const result = await sync(ctx, [
        { path: "drafts/nested/a.txt", deleted: true },
        { path: "drafts/nested/b.txt", deleted: true },
      ]);
      expect(result.deletedFolderPaths).toEqual(["drafts/nested", "drafts"]);
      await assertProjectionMatchesDisk(ctx, ["drafts/nested/a.txt", "drafts/nested/b.txt"]);
    },
  },
  {
    name: "references/imports: turn-scoped paths project instead of silently dropping",
    run: async () => {
      const ctx = await context();
      await write(ctx, "references/brief.txt", "reference");
      await write(ctx, "imports/source.txt", "import");
      await sync(ctx, [
        { path: "references/brief.txt", deleted: false },
        { path: "imports/source.txt", deleted: false },
      ]);
      await assertProjectionMatchesDisk(ctx);
    },
  },
  {
    name: "secret-looking project files sync while empty files remain excluded",
    run: async () => {
      const ctx = await context();
      await write(ctx, "secret.env", "x=y");
      await write(ctx, "empty.txt", "");
      const result = await sync(ctx, [
        { path: "secret.env", deleted: false },
        { path: "empty.txt", deleted: false },
      ]);
      expect(result.skipped).toMatchObject({ empty: 1 });
      expect(result.confirmedPaths).toContain("secret.env");
      await assertProjectionMatchesDisk(ctx, [], ["empty.txt"]);
    },
  },
  {
    name: "unsafe-path classification: traversal manifest is rejected before projection",
    run: async () => {
      const ctx = await context();
      const result = await sync(ctx, [{ path: "../outside.txt", deleted: false }]);
      expect(result.skipped).toMatchObject({ unsafe_path: 1 });
      await assertProjectionMatchesDisk(ctx);
    },
  },
  {
    name: "duplicate-content: relocated existing row is not reinserted",
    run: async () => {
      const ctx = await context();
      await write(ctx, "index.txt", "same");
      await sync(ctx, [{ path: "index.txt", deleted: false }]);
      const row = ctx.pool.files[0];
      if (!row) throw new Error("missing initial projection");
      row.parent_folder_id = "external-folder";
      const result = await sync(ctx, [{ path: "index.txt", deleted: false }]);
      expect(result.skipped.duplicate_content).toBe(1);
      expect(ctx.pool.files).toHaveLength(1);
    },
  },
  {
    name: "legacy flat path: task-root create and delete retain durable projection",
    run: async () => {
      const ctx = await context("legacy");
      await write(ctx, "legacy.txt", "legacy");
      await sync(ctx, [{ path: "legacy.txt", deleted: false }]);
      await unlink(join(ctx.root, "legacy.txt"));
      const result = await sync(ctx, [{ path: "legacy.txt", deleted: true }]);
      expect(result.deletedPaths).toEqual(["legacy.txt"]);
      await assertProjectionMatchesDisk(ctx, ["legacy.txt"]);
    },
  },
  {
    name: "pre-migration row: slash-bearing name derives nested legacy path",
    run: async () => {
      const pool = {
        query: async <T>(sql: string, params: unknown[] = []) => {
          expect(params).toEqual([PROJECT_ID]);
          if (sql.includes("FROM project_folders")) {
            expect(sql).toContain("WHERE project_id = $1");
            return rows([] as T[]);
          }
          expect(sql).toContain("WHERE pf.project_id = $1");
          expect(sql).toContain("pf.deleted_at IS NULL");
          expect(sql).toContain("pf.upload_status = 'active'");
          return rows([
            {
              id: "legacy-file",
              project_id: PROJECT_ID,
              parent_folder_id: null,
              kind: "link",
              name: "images/legacy/hero.url",
              size_bytes: 0,
              storage_path: null,
              external_url: "https://example.test/hero",
              checksum_sha256: null,
            },
          ] as T[]);
        },
      };
      const projection = await loadWorkspaceProjectFilesProjection(
        pool as unknown as Pick<PgPool, "query">,
        new MemoryStorage(),
        PROJECT_ID,
      );
      expect(projection.entries.map((entry) => [entry.entryKind, entry.destinationRelativePath])).toEqual([
        ["directory", "images"],
        ["directory", "images/legacy"],
        ["file", "images/legacy/hero.url"],
      ]);
    },
  },
];

describe("workspace sync file-operation and legacy-path matrix", () => {
  expect(MATRIX).toHaveLength(15);
  test.each(MATRIX)("$name", async ({ run }) => {
    await run();
  });
});
