import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import type { HeadResult, PutOptions, PutResult, Range, StorageDriver } from "@/storage/driver.ts";
import { syncWorkspaceToProjectFiles } from "../workspace-sync.ts";

const TASK_ID = "11111111-1111-4111-8111-111111111111";
const TEAM_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT_ID = "33333333-3333-4333-8333-333333333333";

let workspaceParent: string;
let root: string;

beforeEach(async () => {
  workspaceParent = await mkdtemp(join(tmpdir(), "workspace-sync-empty-"));
  root = join(workspaceParent, "projects", PROJECT_ID);
  await mkdir(root, { recursive: true });
});

afterEach(async () => {
  await rm(workspaceParent, { recursive: true, force: true });
});

describe("empty workspace-file sync", () => {
  test("create-empty syncs a new zero-byte file", async () => {
    const pool = new EmptyFilePool();
    const storage = new MemoryStorage();
    await writeFile(join(root, "note.md"), "");

    const result = await sync(pool, storage, "agent_write", true);

    expect(result.synced).toBe(1);
    expect(result.syncedPaths).toEqual(["note.md"]);
    expect(pool.versions).toHaveLength(1);
    expect(pool.versions[0]?.size_bytes).toBe(0);
    expect(storage.contentText(pool.versions[0]!.storage_path)).toBe("");
  });

  test("truncate-to-empty replaces stale bytes with a zero-byte version", async () => {
    const pool = new EmptyFilePool();
    const storage = new MemoryStorage();
    await writeFile(join(root, "note.md"), "stale content");
    await sync(pool, storage, "agent_write", true);

    await truncate(join(root, "note.md"), 0);
    const result = await sync(pool, storage, "agent_write", true);

    expect(result.synced).toBe(1);
    expect(pool.versions.map((version) => version.size_bytes)).toEqual([13, 0]);
    const current = pool.files[0]?.current_version_id;
    const currentVersion = pool.versions.find((version) => version.id === current);
    expect(currentVersion?.size_bytes).toBe(0);
    expect(storage.contentText(currentVersion!.storage_path)).toBe("");
  });

  test("repeat-empty deduplicates without creating another version", async () => {
    const pool = new EmptyFilePool();
    const storage = new MemoryStorage();
    await writeFile(join(root, "note.md"), "");
    await sync(pool, storage, "agent_write", true);

    const repeat = await sync(pool, storage, "agent_write", true);

    expect(repeat.synced).toBe(0);
    expect(repeat.skipped.unchanged).toBe(1);
    expect(pool.versions).toHaveLength(1);
  });

  test("zero-byte project dotfiles remain durable through the explicit empty-safe path", async () => {
    const pool = new EmptyFilePool();
    const storage = new MemoryStorage();
    await writeFile(join(root, ".gitkeep"), "");
    await writeFile(join(root, ".note"), "");

    const result = await syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
      taskId: TASK_ID,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
      allowEmpty: true,
      touchedFiles: [
        { path: ".gitkeep", deleted: false },
        { path: ".note", deleted: false },
      ],
    });

    expect(result.synced).toBe(2);
    expect(result.skipped.unsafe_path).toBeUndefined();
    expect(pool.files.map((file) => file.metadata.source_path).sort()).toEqual([".gitkeep", ".note"]);
  });

  test("allowEmpty defaults off", async () => {
    const pool = new EmptyFilePool();
    const storage = new MemoryStorage();
    await writeFile(join(root, "note.md"), "");

    const result = await sync(pool, storage, "agent_write");

    expect(result.synced).toBe(0);
    expect(result.skipped.empty).toBe(1);
    expect(pool.files).toHaveLength(0);
  });

  test("legacy-backfill source still skips empty files", async () => {
    const pool = new EmptyFilePool();
    const storage = new MemoryStorage();
    await writeFile(join(root, "note.md"), "");

    const result = await sync(pool, storage, "legacy_import");

    expect(result.synced).toBe(0);
    expect(result.skipped.empty).toBe(1);
    expect(pool.files).toHaveLength(0);
  });
});

function sync(
  pool: EmptyFilePool,
  storage: MemoryStorage,
  sourceKind: "agent_write" | "legacy_import",
  allowEmpty?: boolean,
) {
  return syncWorkspaceToProjectFiles(pool as unknown as PgPool, {
    taskId: TASK_ID,
    cwdPath: root,
    sourceKind,
    storage,
    ...(allowEmpty === undefined ? {} : { allowEmpty }),
    touchedFiles: [{ path: "note.md", deleted: false }],
  });
}

interface FileRow {
  id: string;
  name: string;
  storage_path: string;
  current_version_id: string | null;
  deleted_at: string | null;
  metadata: Record<string, string>;
}

interface VersionRow {
  id: string;
  file_id: string;
  version_number: number;
  storage_path: string;
  size_bytes: number;
  checksum_sha256: string;
}

class EmptyFilePool {
  files: FileRow[] = [];
  versions: VersionRow[] = [];

  async query<T>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    return this.handle<T>(sql, params);
  }

  async connect(): Promise<{
    query: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[]; rowCount: number }>;
    release: () => void;
  }> {
    return {
      query: <T>(sql: string, params: unknown[] = []) => this.handle<T>(sql, params),
      release: () => undefined,
    };
  }

  private async handle<T>(sql: string, params: unknown[]): Promise<{ rows: T[]; rowCount: number }> {
    if (sql === "SELECT set_config($1, 'on', true)") {
      expect(params[0]).toBe("somic.workspace_sync_projection");
      return rows([] as T[]);
    }
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return rows([] as T[]);
    if (sql.includes("SELECT id, team_id, project_id") && sql.includes("FROM tasks")) {
      return rows([{ id: TASK_ID, team_id: TEAM_ID, project_id: PROJECT_ID, created_by: "user" }] as T[]);
    }
    if (sql.includes("pg_advisory_xact_lock")) return rows([] as T[]);
    if (sql === "SELECT id FROM projects WHERE id = $1 FOR KEY SHARE") {
      expect(params[0]).toBe(PROJECT_ID);
      return rows([{ id: PROJECT_ID }] as T[]);
    }
    if (sql.includes("FROM project_files pf") && sql.includes("lower(pf.name) = lower($2)")) {
      const found = this.files.find((file) => file.name.toLowerCase() === String(params[1]).toLowerCase());
      if (!found) return rows([] as T[]);
      const current = this.versions.find((version) => version.id === found.current_version_id);
      return rows([
        {
          id: found.id,
          current_version_id: found.current_version_id,
          current_version_number: current?.version_number ?? null,
          deleted_at: found.deleted_at,
          metadata: found.metadata,
          mime_type: "text/markdown",
          name: found.name,
          current_storage_path: current?.storage_path ?? null,
        },
      ] as T[]);
    }
    if (
      sql.includes("FROM project_files pf") &&
      sql.includes("JOIN project_file_versions pfv") &&
      sql.includes("pfv.checksum_sha256 = $2")
    ) {
      const found = this.files.find((file) => {
        const current = this.versions.find((version) => version.id === file.current_version_id);
        return current?.checksum_sha256 === params[1] && file.metadata.source_path === params[2];
      });
      return rows(found ? ([{ id: found.id }] as T[]) : ([] as T[]));
    }
    if (sql.includes("SELECT id FROM project_files WHERE id = $1 FOR UPDATE")) {
      return rows([{ id: String(params[0]) }] as T[]);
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
          mime_type: "text/markdown",
          name: found.name,
          current_storage_path: current?.storage_path ?? null,
        },
      ] as T[]);
    }
    if (sql.includes("SELECT COALESCE(MAX(version_number), 0) + 1 AS next_version")) {
      const current = this.versions.filter((version) => version.file_id === params[0]);
      const next = Math.max(0, ...current.map((version) => version.version_number)) + 1;
      return rows([{ next_version: next }] as T[]);
    }
    if (sql.includes("INSERT INTO project_files")) {
      this.files.push({
        id: String(params[0]),
        name: String(params[2]),
        storage_path: String(params[4]),
        current_version_id: null,
        deleted_at: null,
        metadata: JSON.parse(String(params[6])) as Record<string, string>,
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
      const found = this.files.find((file) => file.id === params[0]);
      if (found) {
        found.storage_path = String(params[1]);
        found.current_version_id = String(params[3]);
        found.metadata = JSON.parse(String(params[4])) as Record<string, string>;
      }
      return rows([] as T[]);
    }
    if (sql.includes("UPDATE project_files SET metadata")) {
      const found = this.files.find((file) => file.id === params[0]);
      if (found) found.metadata = JSON.parse(String(params[1])) as Record<string, string>;
      return rows([] as T[]);
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
}

function rows<T>(items: T[]): { rows: T[]; rowCount: number } {
  return { rows: items, rowCount: items.length };
}

class MemoryStorage implements StorageDriver {
  readonly kind = "local" as const;
  private readonly contents = new Map<string, Uint8Array>();

  contentText(key: string): string {
    return new TextDecoder().decode(this.contents.get(key));
  }

  async put(key: string, stream: ReadableStream, _opts: PutOptions): Promise<PutResult> {
    this.contents.set(key, new Uint8Array(await new Response(stream).arrayBuffer()));
    return { etag: `etag:${key}` };
  }

  async getStream(key: string, _range?: Range): Promise<ReadableStream> {
    const bytes = this.contents.get(key);
    if (!bytes) throw new Error(`missing storage key: ${key}`);
    const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    return new Response(body).body!;
  }

  async head(_key: string): Promise<HeadResult | null> {
    return null;
  }

  async delete(_key: string): Promise<void> {}
  async copy(_srcKey: string, _dstKey: string): Promise<void> {}
}
