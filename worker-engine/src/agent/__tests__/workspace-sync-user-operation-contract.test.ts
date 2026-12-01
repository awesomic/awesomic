import { beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getTestPool, isDbReachable, type PgClient as TestPgClient } from "@/__tests__/setup.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectEventBus } from "@/events/project-event-bus.ts";
import type { HeadResult, PutOptions, PutResult, Range, StorageDriver } from "@/storage/driver.ts";
import { createTurnTouchedFileTracker, mergeTurnTouchedFilesWithWorkspacePull } from "../turn-touched-files.ts";
import { WORKSPACE_DELETE_AUTHORITY, WORKSPACE_DELETE_AUTHORITY_METADATA_KEY } from "../workspace-deletion-contract.ts";
import { PROJECT_FILE_UPLOADS_WORKSPACE_BUCKET } from "../workspace-seed-paths.ts";
import {
  syncWorkspaceToProjectFiles,
  syncWorkspaceToProjectFilesAndPublishReady,
  type WorkspaceSyncInput,
  type WorkspaceSyncResult,
  writeCanonicalProjectFileInTransaction,
} from "../workspace-sync.ts";
import { createRaceHarness } from "./race-harness.ts";

const TASK_A = "11111111-1111-4111-8111-111111111111";
const TASK_B = "66666666-6666-4666-8666-666666666666";
const TEAM_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const SESSION_A = "44444444-4444-4444-8444-444444444444";
const SESSION_B = "77777777-7777-4777-8777-777777777777";

interface ContractFileRow {
  id: string;
  name: string;
  storage_path: string;
  current_version_id: string | null;
  parent_folder_id: string | null;
  deleted_at: string | null;
  metadata: Record<string, string>;
}

interface ContractVersionRow {
  id: string;
  file_id: string;
  version_number: number;
  storage_path: string;
  size_bytes: number;
  checksum_sha256: string;
}

interface PublishedEvent {
  type: string;
  payload: Record<string, unknown>;
}

class ContractFakePool {
  files: ContractFileRow[] = [];
  folders: Array<{ id: string; parent_folder_id: string | null; name: string; deleted_at: string | null }> = [];
  versions: ContractVersionRow[] = [];
  commitCount = 0;
  private readonly providerOptions: Record<string, unknown> = {};
  private transactionFilesSnapshot: ContractFileRow[] | null = null;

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
    if (sql.includes("workspace_unowned_deletion_candidates")) return rows([] as T[]);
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
      this.commitCount += 1;
      this.transactionFilesSnapshot = null;
      return rows([] as T[]);
    }
    if (sql.includes("JOIN agent_sessions AS candidate")) {
      return rows([{ provider_options: this.providerOptions }] as T[]);
    }
    if (sql.includes("SELECT id FROM tasks") && sql.includes("FOR UPDATE")) {
      return rows([{ id: String(params[0]) }] as T[]);
    }
    if (sql.includes("FROM agent_sessions") && sql.includes("FOR UPDATE")) {
      return rows([{ id: String(params[0]), provider_options: this.providerOptions }] as T[]);
    }
    if (sql.includes("UPDATE agent_sessions") && sql.includes("jsonb_set")) {
      this.providerOptions[String(params[1])] = JSON.parse(String(params[2])) as unknown;
      return rows([{ provider_options: this.providerOptions }] as T[]);
    }
    if (sql.includes("SELECT id, team_id, project_id") && sql.includes("FROM tasks")) {
      return rows([{ id: String(params[0]), team_id: TEAM_ID, project_id: PROJECT_ID, created_by: "user" }] as T[]);
    }
    if (sql.includes("SELECT id FROM tasks") && sql.includes("project_id = $2")) {
      return rows(params[1] === PROJECT_ID ? ([{ id: String(params[0]) }] as T[]) : ([] as T[]));
    }
    if (sql.includes("pg_advisory_xact_lock")) return rows([] as T[]);
    if (sql.includes("SELECT id FROM projects") && sql.includes("FOR KEY SHARE")) {
      return rows(params[0] === PROJECT_ID ? ([{ id: PROJECT_ID }] as T[]) : ([] as T[]));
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
        return (
          file.deleted_at === null && current?.checksum_sha256 === checksum && file.metadata.source_path === sourcePath
        );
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
      const found = matches.find((file) => file.deleted_at === null) ?? matches[0];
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
          current_storage_path: current?.storage_path ?? null,
        },
      ] as T[]);
    }
    if (sql.includes("SELECT id FROM project_files WHERE id = $1 FOR UPDATE")) {
      return rows(
        this.files.some((file) => file.id === params[0]) ? ([{ id: String(params[0]) }] as T[]) : ([] as T[]),
      );
    }
    if (sql.includes("FROM project_files pf") && sql.includes("FOR UPDATE")) {
      const found = this.files.find((file) => file.id === params[0]);
      if (!found) return rows([] as T[]);
      const current = this.versions.find((version) => version.id === found.current_version_id);
      return rows([
        {
          ...found,
          project_id: PROJECT_ID,
          current_storage_path: current?.storage_path ?? null,
          current_size_bytes: current?.size_bytes ?? null,
          current_checksum_sha256: current?.checksum_sha256 ?? null,
          mime_type: "text/plain",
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
    if (sql.includes("SET deleted_at = NULL") && sql.includes("metadata = metadata - $2")) {
      const file = this.files.find((candidate) => candidate.id === params[0]);
      if (file) {
        file.deleted_at = null;
        delete file.metadata[String(params[1])];
      }
      return rows([] as T[]);
    }
    if (sql.includes("metadata ->> 'source_path' = ANY($3::text[])") && sql.includes("FOR UPDATE")) {
      const selectedPaths = new Set((params[2] as string[]) ?? []);
      const ownerTaskId = typeof params[3] === "string" ? params[3] : null;
      return rows(
        this.files
          .filter(
            (file) =>
              file.deleted_at === null &&
              selectedPaths.has(file.metadata.source_path ?? "") &&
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
          params[1] === PROJECT_ID &&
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
      return rows(
        this.files
          .filter((file) => file.deleted_at === null)
          .map((file) => ({ id: file.id, source_path: file.metadata.source_path })) as T[],
      );
    }
    if (sql.includes("SET deleted_at = NOW()")) {
      const file = this.files.find(
        (candidate) => candidate.id === params[0] && params[1] === PROJECT_ID && candidate.deleted_at === null,
      );
      if (file) {
        file.deleted_at = new Date().toISOString();
        if (typeof params[2] === "string" && typeof params[3] === "string") {
          file.metadata[params[2]] = params[3];
        }
      }
      return rows(file && sql.includes("RETURNING id") ? ([{ id: file.id }] as T[]) : ([] as T[]));
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
}

function rows<T>(selected: T[]): { rows: T[]; rowCount: number } {
  return { rows: selected, rowCount: selected.length };
}

class MemoryStorage implements StorageDriver {
  readonly kind = "local" as const;
  readonly puts: Array<{ key: string; contentType: string; sizeBytes: number }> = [];
  private readonly contents = new Map<string, Uint8Array>();

  text(key: string): string {
    const bytes = this.contents.get(key);
    if (!bytes) throw new Error(`missing memory storage key: ${key}`);
    return new TextDecoder().decode(bytes);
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

interface ContractContext {
  parent: string;
  root: string;
  pool: ContractFakePool;
  storage: MemoryStorage;
  events: PublishedEvent[];
}

async function createContext(mode: "project" | "task" = "project"): Promise<ContractContext> {
  const parent = await mkdtemp(join(tmpdir(), "workspace-sync-user-contract-"));
  const root = mode === "project" ? join(parent, "projects", PROJECT_ID) : join(parent, TASK_A);
  await mkdir(root, { recursive: true });
  return { parent, root, pool: new ContractFakePool(), storage: new MemoryStorage(), events: [] };
}

async function write(ctx: ContractContext, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(ctx.root, path)), { recursive: true });
  await writeFile(join(ctx.root, path), content, "utf8");
}

function eventBus(ctx: ContractContext): ProjectEventBus {
  return {
    async publish(_projectId, event) {
      ctx.events.push(event);
    },
    async subscribe() {},
    async unsubscribe() {},
    async shutdown() {},
  };
}

async function sync(ctx: ContractContext, overrides: Partial<WorkspaceSyncInput> = {}): Promise<WorkspaceSyncResult> {
  const touchedFiles = overrides.touchedFiles ?? (await normalizedSuccessfulPullManifest(ctx));
  return syncWorkspaceToProjectFilesAndPublishReady(
    ctx.pool as unknown as PgPool,
    {
      taskId: TASK_A,
      sessionId: SESSION_A,
      cwdPath: ctx.root,
      sourceKind: "agent_write",
      storage: ctx.storage,
      allowEmpty: true,
      ...overrides,
      touchedFiles,
    },
    eventBus(ctx),
  );
}

async function normalizedSuccessfulPullManifest(ctx: ContractContext): Promise<WorkspaceSyncInput["touchedFiles"]> {
  const changedPaths = await listRegularWorkspacePaths(ctx.root);
  const livePathSet = new Set(changedPaths);
  const deletedPaths = ctx.pool.files
    .filter((candidate) => candidate.deleted_at === null)
    .flatMap((candidate) => {
      const path = candidate.metadata.source_path;
      return path && !livePathSet.has(path) ? [path] : [];
    });
  const providerTracker = createTurnTouchedFileTracker(ctx.root);
  for (const path of changedPaths) providerTracker.observe({ path, deleted: false });
  for (const path of deletedPaths) providerTracker.observe({ path, deleted: true });
  return mergeTurnTouchedFilesWithWorkspacePull(ctx.root, providerTracker.snapshot(), {
    status: "completed",
    deletionsAuthoritative: true,
    result: { changedPaths, deletedPaths },
  });
}

async function listRegularWorkspacePaths(root: string, relativeDir = ""): Promise<string[]> {
  const entries = await readdir(join(root, relativeDir), { withFileTypes: true });
  const paths: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) paths.push(...(await listRegularWorkspacePaths(root, relativePath)));
    else if (entry.isFile()) paths.push(relativePath);
  }
  return paths.sort();
}

function file(ctx: ContractContext, path: string): ContractFileRow {
  const found = ctx.pool.files.find((candidate) => candidate.metadata.source_path === path);
  if (!found) throw new Error(`missing projected file: ${path}`);
  return found;
}

function currentVersion(ctx: ContractContext, path: string): ContractVersionRow {
  const projected = file(ctx, path);
  const found = ctx.pool.versions.find((candidate) => candidate.id === projected.current_version_id);
  if (!found) throw new Error(`missing current version: ${path}`);
  return found;
}

function activePaths(ctx: ContractContext): string[] {
  return ctx.pool.files
    .filter((candidate) => candidate.deleted_at === null)
    .flatMap((candidate) => (candidate.metadata.source_path ? [candidate.metadata.source_path] : []))
    .sort();
}

function tombstonedPaths(ctx: ContractContext): string[] {
  return ctx.pool.files
    .filter((candidate) => candidate.deleted_at !== null)
    .flatMap((candidate) => (candidate.metadata.source_path ? [candidate.metadata.source_path] : []))
    .sort();
}

function versionsFor(ctx: ContractContext, path: string): ContractVersionRow[] {
  const projected = file(ctx, path);
  return ctx.pool.versions.filter((candidate) => candidate.file_id === projected.id);
}

function lastEventPaths(ctx: ContractContext): string[] {
  const paths = ctx.events.at(-1)?.payload.paths;
  if (!Array.isArray(paths) || !paths.every((path) => typeof path === "string")) return [];
  return [...paths].sort();
}

function normalizedProjection(ctx: ContractContext): unknown {
  return {
    rows: ctx.pool.files
      .map((candidate) => {
        const version = ctx.pool.versions.find((item) => item.id === candidate.current_version_id);
        return {
          path: candidate.metadata.source_path,
          deleted: candidate.deleted_at !== null,
          size: version?.size_bytes ?? null,
          versions: ctx.pool.versions.filter((item) => item.file_id === candidate.id).length,
        };
      })
      .sort((left, right) => String(left.path).localeCompare(String(right.path))),
    events: ctx.events.map((event) => ({
      type: event.type,
      paths: [...((event.payload.paths as string[]) ?? [])].sort(),
    })),
  };
}

type ContractProvider = "claude" | "codex" | "opencode" | "cursor";

/**
 * This contract deliberately starts at the provider-neutral sync boundary.
 * Provider adapter/event parsing has its own tests; here each provider label
 * must converge through the real tracker + merge path before durable sync.
 */
function normalizedTouchedFilesForProvider(
  provider: ContractProvider,
  root: string,
  relativePath = "parity.txt",
): WorkspaceSyncInput["touchedFiles"] {
  const observedPath: Record<ContractProvider, string> = {
    claude: join(root, relativePath),
    codex: relativePath,
    opencode: `./${relativePath}`,
    cursor: join(root, ".", relativePath),
  };
  const tracker = createTurnTouchedFileTracker(root);
  tracker.observe({ path: observedPath[provider], deleted: false });
  return mergeTurnTouchedFilesWithWorkspacePull(root, tracker.snapshot(), { status: "not-required" });
}

interface ContractCase {
  name: string;
  run: () => Promise<void>;
}

const CONTRACT_CASES: ContractCase[] = [
  {
    name: "create",
    run: async () => {
      const ctx = await createContext();
      try {
        await write(ctx, "notes/launch.txt", "launch notes");
        await sync(ctx);
        expect(activePaths(ctx)).toEqual(["notes/launch.txt"]);
        expect(currentVersion(ctx, "notes/launch.txt").size_bytes).toBe(12);
        expect(lastEventPaths(ctx)).toEqual(["notes/launch.txt"]);
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
  {
    name: "edit",
    run: async () => {
      const ctx = await createContext();
      try {
        await write(ctx, "draft.md", "first");
        await sync(ctx);
        await write(ctx, "draft.md", "second draft");
        await sync(ctx);
        expect(versionsFor(ctx, "draft.md")).toHaveLength(2);
        expect(ctx.storage.text(currentVersion(ctx, "draft.md").storage_path)).toBe("second draft");
        expect(lastEventPaths(ctx)).toEqual(["draft.md"]);
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
  {
    name: "identical-edit",
    run: async () => {
      const ctx = await createContext();
      try {
        await write(ctx, "draft.md", "unchanged");
        await sync(ctx);
        const repeated = await sync(ctx);
        expect(repeated.synced).toBe(0);
        expect(versionsFor(ctx, "draft.md")).toHaveLength(1);
        expect(ctx.storage.puts).toHaveLength(1);
        expect(lastEventPaths(ctx)).toEqual(["draft.md"]);
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
  {
    name: "append",
    run: async () => {
      const ctx = await createContext();
      try {
        await write(ctx, "log.txt", "alpha");
        await sync(ctx);
        await writeFile(join(ctx.root, "log.txt"), " beta", { flag: "a" });
        await sync(ctx);
        expect(versionsFor(ctx, "log.txt")).toHaveLength(2);
        expect(ctx.storage.text(currentVersion(ctx, "log.txt").storage_path)).toBe("alpha beta");
        expect(lastEventPaths(ctx)).toEqual(["log.txt"]);
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
  {
    name: "create-empty",
    run: async () => {
      const ctx = await createContext();
      try {
        await write(ctx, "later.md", "");
        await sync(ctx);
        expect(activePaths(ctx)).toEqual(["later.md"]);
        expect(currentVersion(ctx, "later.md").size_bytes).toBe(0);
        expect(lastEventPaths(ctx)).toEqual(["later.md"]);
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
  {
    name: "truncate-empty",
    run: async () => {
      const ctx = await createContext();
      try {
        await write(ctx, "draft.txt", "remove this");
        await sync(ctx);
        await truncate(join(ctx.root, "draft.txt"), 0);
        await sync(ctx);
        expect(versionsFor(ctx, "draft.txt")).toHaveLength(2);
        expect(currentVersion(ctx, "draft.txt").size_bytes).toBe(0);
        expect(ctx.storage.text(currentVersion(ctx, "draft.txt").storage_path)).toBe("");
        expect(lastEventPaths(ctx)).toEqual(["draft.txt"]);
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
  {
    name: "copy",
    run: async () => {
      const ctx = await createContext();
      try {
        await write(ctx, "source.txt", "shared copy");
        await sync(ctx);
        await copyFile(join(ctx.root, "source.txt"), join(ctx.root, "copy.txt"));
        await sync(ctx);
        expect(activePaths(ctx)).toEqual(["copy.txt", "source.txt"]);
        expect(file(ctx, "copy.txt").id).not.toBe(file(ctx, "source.txt").id);
        expect(ctx.storage.text(currentVersion(ctx, "copy.txt").storage_path)).toBe("shared copy");
        expect(lastEventPaths(ctx)).toEqual(["copy.txt", "source.txt"]);
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
  {
    name: "rename",
    run: async () => {
      const ctx = await createContext();
      try {
        await write(ctx, "before.txt", "renamed");
        await sync(ctx);
        await rename(join(ctx.root, "before.txt"), join(ctx.root, "after.txt"));
        await sync(ctx);
        expect(activePaths(ctx)).toEqual(["after.txt"]);
        expect(tombstonedPaths(ctx)).toEqual(["before.txt"]);
        expect(lastEventPaths(ctx)).toEqual(["after.txt", "before.txt"]);
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
  {
    name: "move",
    run: async () => {
      const ctx = await createContext();
      try {
        await write(ctx, "inbox/card.txt", "card");
        await sync(ctx);
        await mkdir(join(ctx.root, "archive"), { recursive: true });
        await rename(join(ctx.root, "inbox/card.txt"), join(ctx.root, "archive/card.txt"));
        await sync(ctx);
        expect(activePaths(ctx)).toEqual(["archive/card.txt"]);
        expect(tombstonedPaths(ctx)).toEqual(["inbox/card.txt"]);
        expect(lastEventPaths(ctx)).toEqual(["archive/card.txt", "inbox/card.txt"]);
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
  {
    name: "rename-over",
    run: async () => {
      const ctx = await createContext();
      try {
        await write(ctx, "source.txt", "source wins");
        await write(ctx, "target.txt", "old target");
        await sync(ctx);
        await rename(join(ctx.root, "source.txt"), join(ctx.root, "target.txt"));
        await sync(ctx);
        expect(activePaths(ctx)).toEqual(["target.txt"]);
        expect(tombstonedPaths(ctx)).toEqual(["source.txt"]);
        expect(
          ctx.pool.files.filter(
            (candidate) => candidate.metadata.source_path === "target.txt" && candidate.deleted_at === null,
          ),
        ).toHaveLength(1);
        expect(ctx.storage.text(currentVersion(ctx, "target.txt").storage_path)).toBe("source wins");
        expect(lastEventPaths(ctx)).toEqual(["source.txt", "target.txt"]);
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
  {
    name: "case-only rename",
    run: async () => {
      const ctx = await createContext();
      try {
        await write(ctx, "Draft.txt", "case-safe");
        await sync(ctx);
        await rename(join(ctx.root, "Draft.txt"), join(ctx.root, "draft.txt"));
        await sync(ctx);
        expect(activePaths(ctx)).toEqual(["draft.txt"]);
        expect(ctx.pool.files.filter((candidate) => candidate.deleted_at === null)).toHaveLength(1);
        expect(file(ctx, "draft.txt").name).toBe("Draft.txt");
        expect(lastEventPaths(ctx)).toEqual(["draft.txt"]);
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
  {
    name: "delete-one",
    run: async () => {
      const ctx = await createContext();
      try {
        await write(ctx, "keep.txt", "keep");
        await write(ctx, "remove.txt", "remove");
        await sync(ctx);
        await unlink(join(ctx.root, "remove.txt"));
        await sync(ctx);
        expect(activePaths(ctx)).toEqual(["keep.txt"]);
        expect(tombstonedPaths(ctx)).toEqual(["remove.txt"]);
        expect(lastEventPaths(ctx)).toEqual(["keep.txt", "remove.txt"]);
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
  {
    name: "delete-many",
    run: async () => {
      const ctx = await createContext();
      try {
        await write(ctx, "one.txt", "one");
        await write(ctx, "two.txt", "two");
        await write(ctx, "keep.txt", "keep");
        await sync(ctx);
        await unlink(join(ctx.root, "one.txt"));
        await unlink(join(ctx.root, "two.txt"));
        await sync(ctx);
        expect(activePaths(ctx)).toEqual(["keep.txt"]);
        expect(tombstonedPaths(ctx)).toEqual(["one.txt", "two.txt"]);
        expect(lastEventPaths(ctx)).toEqual(["keep.txt", "one.txt", "two.txt"]);
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
  {
    name: "delete-folder",
    run: async () => {
      const ctx = await createContext();
      try {
        await write(ctx, "archive/one.txt", "one");
        await write(ctx, "archive/nested/two.txt", "two");
        await write(ctx, "safe/keep.txt", "keep");
        await sync(ctx);
        await rm(join(ctx.root, "archive"), { recursive: true });
        await sync(ctx);
        expect(activePaths(ctx)).toEqual(["safe/keep.txt"]);
        expect(tombstonedPaths(ctx)).toEqual(["archive/nested/two.txt", "archive/one.txt"]);
        expect(lastEventPaths(ctx)).toEqual(["archive/nested/two.txt", "archive/one.txt", "safe/keep.txt"]);
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
  {
    name: "delete+recreate (race)",
    run: async () => {
      const ctx = await createContext();
      try {
        await write(ctx, "shared.txt", "old");
        await sync(ctx);
        await unlink(join(ctx.root, "shared.txt"));
        const race = createRaceHarness({ deleteTurn: ["recheck"], recreateTurn: ["read"] });
        const deletion = syncWorkspaceToProjectFiles(
          ctx.pool as unknown as PgPool,
          {
            taskId: TASK_A,
            sessionId: SESSION_A,
            cwdPath: ctx.root,
            sourceKind: "agent_write",
            storage: ctx.storage,
            allowEmpty: true,
            touchedFiles: [{ path: "shared.txt", deleted: true }],
          },
          { beforeRecheckTouchedDeletions: () => race.pauseAt("deleteTurn", "recheck") },
        );
        await race.waitUntilPaused("deleteTurn", "recheck");
        await write(ctx, "shared.txt", "recreated");
        const recreation = syncWorkspaceToProjectFiles(
          ctx.pool as unknown as PgPool,
          {
            taskId: TASK_A,
            sessionId: SESSION_B,
            cwdPath: ctx.root,
            sourceKind: "agent_write",
            storage: ctx.storage,
            allowEmpty: true,
            touchedFiles: [{ path: "shared.txt", deleted: false }],
          },
          { beforeReadTouchedFile: () => race.pauseAt("recreateTurn", "read") },
        );
        await race.waitUntilPaused("recreateTurn", "read");
        race.release("recreateTurn", "read");
        await recreation;
        race.release("deleteTurn", "recheck");
        const stale = await deletion;
        race.assertComplete();
        expect(stale.deletedPaths).toEqual([]);
        expect(activePaths(ctx)).toEqual(["shared.txt"]);
        expect(ctx.storage.text(currentVersion(ctx, "shared.txt").storage_path)).toBe("recreated");
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
  {
    name: "concurrent chats",
    run: async () => {
      const ctx = await createContext("task");
      try {
        await write(ctx, "shared.txt", "chat B owns this");
        await sync(ctx);
        const shared = file(ctx, "shared.txt");
        shared.metadata.task_id = TASK_B;
        shared.metadata.session_id = SESSION_B;
        expect(shared.metadata.task_id).toBe(TASK_B);
        await unlink(join(ctx.root, "shared.txt"));
        ctx.events.length = 0;
        const staleDelete = await sync(ctx, {
          taskId: TASK_A,
          sessionId: SESSION_A,
          touchedFiles: [{ path: "shared.txt", deleted: true }],
        });
        expect(staleDelete.deletedPaths).toEqual([]);
        expect(shared.deleted_at).toBeNull();
        expect(ctx.events).toEqual([]);
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
  {
    name: "partial-bridge-failure",
    run: async () => {
      const ctx = await createContext("task");
      try {
        await write(ctx, "survivor.txt", "durable");
        await sync(ctx);
        await unlink(join(ctx.root, "survivor.txt"));
        ctx.events.length = 0;
        const suppressed = await sync(ctx, { touchedFiles: [] });
        expect(suppressed.deletedPaths).toEqual([]);
        expect(file(ctx, "survivor.txt").deleted_at).toBeNull();
        expect(ctx.events).toEqual([]);
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
  {
    name: "malformed/missing origin metadata",
    run: async () => {
      for (const metadataCase of ["malformed", "missing"] as const) {
        const ctx = await createContext("task");
        try {
          await write(ctx, "ghost.txt", "ghost");
          await write(ctx, "owned.txt", "owned");
          await sync(ctx);
          const ghost = file(ctx, "ghost.txt");
          if (metadataCase === "malformed") ghost.metadata.task_id = "not-a-uuid";
          else delete ghost.metadata.task_id;
          await unlink(join(ctx.root, "ghost.txt"));
          await unlink(join(ctx.root, "owned.txt"));
          ctx.events.length = 0;
          const result = await sync(ctx, {
            touchedFiles: [
              { path: "ghost.txt", deleted: true },
              { path: "owned.txt", deleted: true },
            ],
          });
          expect(result.deletedPaths).toEqual(["owned.txt"]);
          expect(ghost.deleted_at).toBeNull();
          expect(file(ctx, "owned.txt").deleted_at).not.toBeNull();
          expect(lastEventPaths(ctx)).toEqual(["owned.txt"]);
        } finally {
          await rm(ctx.parent, { recursive: true, force: true });
        }
      }
    },
  },
  {
    name: "deletion-only event",
    run: async () => {
      const ctx = await createContext("task");
      try {
        await write(ctx, "remove.txt", "remove");
        await sync(ctx);
        await unlink(join(ctx.root, "remove.txt"));
        ctx.events.length = 0;
        const result = await sync(ctx, { touchedFiles: [{ path: "remove.txt", deleted: true }] });
        expect(result.confirmedPaths).toEqual([]);
        expect(result.deletedPaths).toEqual(["remove.txt"]);
        expect(tombstonedPaths(ctx)).toEqual(["remove.txt"]);
        expect(ctx.events).toEqual([
          {
            type: "project_file_ready",
            payload: { task_id: TASK_A, session_id: SESSION_A, paths: ["remove.txt"] },
          },
        ]);
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
  {
    name: "provider input parity (normalized sync boundary)",
    run: async () => {
      const projections: unknown[] = [];
      const normalizedInputs: WorkspaceSyncInput["touchedFiles"][] = [];
      for (const provider of ["claude", "codex", "opencode", "cursor"] as const) {
        const ctx = await createContext();
        try {
          await write(ctx, "parity.txt", "same normalized input");
          const touchedFiles = normalizedTouchedFilesForProvider(provider, ctx.root);
          normalizedInputs.push(touchedFiles);
          await sync(ctx, { touchedFiles });
          expect(activePaths(ctx)).toEqual(["parity.txt"]);
          expect(currentVersion(ctx, "parity.txt").size_bytes).toBe(21);
          expect(lastEventPaths(ctx)).toEqual(["parity.txt"]);
          projections.push(normalizedProjection(ctx));
        } finally {
          await rm(ctx.parent, { recursive: true, force: true });
        }
      }
      expect(normalizedInputs).toEqual([
        [{ path: "parity.txt", deleted: false }],
        [{ path: "parity.txt", deleted: false }],
        [{ path: "parity.txt", deleted: false }],
        [{ path: "parity.txt", deleted: false }],
      ]);
      expect(projections).toEqual([projections[0], projections[0], projections[0], projections[0]]);
    },
  },
  {
    name: "provider-switch input parity (normalized sync boundary)",
    run: async () => {
      const ctx = await createContext();
      try {
        await write(ctx, "switch.txt", "claude");
        const claudeTouchedFiles = normalizedTouchedFilesForProvider("claude", ctx.root, "switch.txt");
        await sync(ctx, {
          sessionId: SESSION_A,
          touchedFiles: claudeTouchedFiles,
        });
        await write(ctx, "switch.txt", "claude to codex");
        const codexTouchedFiles = normalizedTouchedFilesForProvider("codex", ctx.root, "switch.txt");
        await sync(ctx, {
          sessionId: SESSION_B,
          touchedFiles: codexTouchedFiles,
        });
        expect(claudeTouchedFiles).toEqual(codexTouchedFiles);
        expect(activePaths(ctx)).toEqual(["switch.txt"]);
        expect(versionsFor(ctx, "switch.txt")).toHaveLength(2);
        expect(file(ctx, "switch.txt").metadata.session_id).toBe(SESSION_B);
        expect(ctx.storage.text(currentVersion(ctx, "switch.txt").storage_path)).toBe("claude to codex");
        expect(ctx.events.map((event) => event.payload.paths)).toEqual([["switch.txt"], ["switch.txt"]]);
      } finally {
        await rm(ctx.parent, { recursive: true, force: true });
      }
    },
  },
];

describe("workspace sync user-operation contract", () => {
  expect(CONTRACT_CASES).toHaveLength(21);

  test.each(CONTRACT_CASES)("$name", async ({ run }) => {
    await run();
  });
});

interface PostgresContractContext {
  parent: string;
  root: string;
  pool: PgPool;
  storage: MemoryStorage;
  teamId: string;
  userId: string;
  projectId: string;
  taskId: string;
  otherTaskId: string;
  sessionA: string;
  sessionB: string;
}

interface DurableFileProjection {
  id: string;
  source_path: string | null;
  owner_task_id: string | null;
  owner_session_id: string | null;
  deleted_at: string | null;
  current_version_number: number | null;
  current_storage_path: string | null;
  version_count: string;
}

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("workspace sync PostgreSQL durable contract", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = (await getTestPool()) as PgPool;
  }, 60_000);

  test("an enabled migrated project accepts canonical sync while direct Files writes stay fenced", async () => {
    const ctx = await createPostgresContext(pool);
    try {
      await ctx.pool.query(
        `INSERT INTO project_workspace_rollout_state (
           project_id, operation_id, cohort_key, origin, state,
           quiesced_at, apply_started_at, applied_at, enabled_at
         ) VALUES ($1, $2, 'manual', 'migrated_project', 'enabled', NOW(), NOW(), NOW(), NOW())`,
        [ctx.projectId, randomUUID()],
      );
      await ctx.pool.query(`UPDATE projects SET workspace_model_enabled = TRUE WHERE id = $1`, [ctx.projectId]);

      await writePostgresFile(ctx, "after-flip/nested.txt", "canonical after flip");
      const result = await syncPostgres(ctx, ctx.sessionA, [{ path: "after-flip/nested.txt", deleted: false }]);
      const projection = await loadDurableProjection(ctx, "after-flip/nested.txt");
      expect(result.syncedPaths).toEqual(["after-flip/nested.txt"]);
      expect(ctx.storage.text(projection.current_storage_path as string)).toBe("canonical after flip");

      await writePostgresFile(ctx, "after-flip/delete-me.txt", "delete after flip");
      await syncPostgres(ctx, ctx.sessionA, [{ path: "after-flip/delete-me.txt", deleted: false }]);
      await unlink(join(ctx.root, "after-flip/delete-me.txt"));
      const deleted = await syncPostgres(ctx, ctx.sessionA, [{ path: "after-flip/delete-me.txt", deleted: true }]);
      expect(deleted.deletedPaths).toEqual(["after-flip/delete-me.txt"]);
      expect((await loadDurableProjection(ctx, "after-flip/delete-me.txt")).deleted_at).not.toBeNull();

      await expect(
        ctx.pool.query(
          `INSERT INTO project_files (project_id, kind, name, storage_path, size_bytes)
           VALUES ($1, 'file', 'forbidden.txt', 'forbidden', 1)`,
          [ctx.projectId],
        ),
      ).rejects.toMatchObject({ code: "P0001", message: "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED" });
      await expect(
        ctx.pool.query(`INSERT INTO project_folders (project_id, name) VALUES ($1, 'forbidden')`, [ctx.projectId]),
      ).rejects.toMatchObject({ code: "P0001", message: "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED" });
    } finally {
      await ctx.pool.query(`DELETE FROM project_workspace_rollout_state WHERE project_id = $1`, [ctx.projectId]);
      await cleanupPostgresContext(ctx);
    }
  });

  test("create and edit commit real JSONB ownership plus append-only versions", async () => {
    const ctx = await createPostgresContext(pool);
    try {
      await writePostgresFile(ctx, "notes/launch.txt", "first");
      await syncPostgres(ctx, ctx.sessionA, [{ path: "notes/launch.txt", deleted: false }]);
      await writePostgresFile(ctx, "notes/launch.txt", "second draft");
      await syncPostgres(ctx, ctx.sessionB, [{ path: "notes/launch.txt", deleted: false }]);

      const projection = await loadDurableProjection(ctx, "notes/launch.txt");
      expect(projection.source_path).toBe("notes/launch.txt");
      expect(projection.owner_task_id).toBe(ctx.taskId);
      expect(projection.owner_session_id).toBe(ctx.sessionB);
      expect(projection.deleted_at).toBeNull();
      expect(projection.current_version_number).toBe(2);
      expect(projection.version_count).toBe("2");
      expect(ctx.storage.text(projection.current_storage_path as string)).toBe("second draft");
    } finally {
      await cleanupPostgresContext(ctx);
    }
  });

  test("task-scoped delete honors the real JSONB owner predicate", async () => {
    const ctx = await createPostgresContext(pool, "task");
    try {
      await writePostgresFile(ctx, "shared.txt", "owned elsewhere");
      await syncPostgres(ctx, ctx.sessionA, [{ path: "shared.txt", deleted: false }]);
      await ctx.pool.query(
        `UPDATE project_files
            SET metadata = jsonb_set(metadata, '{task_id}', to_jsonb($2::text))
          WHERE project_id = $1
            AND metadata ->> 'source_path' = 'shared.txt'`,
        [ctx.projectId, ctx.otherTaskId],
      );
      await unlink(join(ctx.root, "shared.txt"));

      const result = await syncPostgres(ctx, ctx.sessionA, [{ path: "shared.txt", deleted: true }]);
      const projection = await loadDurableProjection(ctx, "shared.txt");
      expect(result.deletedPaths).toEqual([]);
      expect(projection.owner_task_id).toBe(ctx.otherTaskId);
      expect(projection.deleted_at).toBeNull();
    } finally {
      await cleanupPostgresContext(ctx);
    }
  });

  test("a turn-touched upload deletion is a normal restorable workspace-scan tombstone", async () => {
    const ctx = await createPostgresContext(pool, "task");
    const fileId = randomUUID();
    const versionId = randomUUID();
    const sourcePath = "user-upload.txt";
    const workspacePath = `${PROJECT_FILE_UPLOADS_WORKSPACE_BUCKET}/${fileId}/${sourcePath}`;
    const storagePath = `files/${fileId}/1/user-upload.txt`;
    const bytes = new TextEncoder().encode("durable user upload");
    const checksum = createHash("sha256").update(bytes).digest("hex");
    try {
      await ctx.storage.put(
        storagePath,
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        { contentType: "text/plain", sizeBytes: bytes.byteLength },
      );
      await ctx.pool.query(
        `INSERT INTO project_files (
           id, project_id, kind, name, mime_type, storage_path, size_bytes,
           upload_status, purpose, metadata
         ) VALUES ($1, $2, 'file', $3, 'text/plain', $4, $5, 'active', 'chat_attachment', $6::jsonb)`,
        [
          fileId,
          ctx.projectId,
          sourcePath,
          storagePath,
          bytes.byteLength,
          JSON.stringify({ source_kind: "chat_attachment", source_path: sourcePath }),
        ],
      );
      await ctx.pool.query(
        `INSERT INTO project_file_versions (
           id, file_id, version_number, storage_path, size_bytes, checksum_sha256, change_note
         ) VALUES ($1, $2, 1, $3, $4, $5, 'chat_attachment')`,
        [versionId, fileId, storagePath, bytes.byteLength, checksum],
      );
      await ctx.pool.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [fileId, versionId]);
      await mkdir(join(ctx.root, dirname(workspacePath)), { recursive: true });
      await writeFile(join(ctx.root, workspacePath), bytes);
      await unlink(join(ctx.root, workspacePath));

      const result = await syncPostgres(ctx, ctx.sessionA, [{ path: workspacePath, deleted: true }]);
      const row = await ctx.pool.query<{
        current_version_id: string | null;
        delete_authority: string | null;
        deleted_at: string | null;
      }>(
        `SELECT deleted_at, current_version_id,
                metadata ->> $2 AS delete_authority
           FROM project_files
          WHERE id = $1`,
        [fileId, WORKSPACE_DELETE_AUTHORITY_METADATA_KEY],
      );

      expect(result.deletedPaths).toEqual([workspacePath]);
      expect(result.unownedDeletionPaths).toEqual([]);
      expect(result.restoredUnownedDeletionPaths).toEqual([]);
      expect(row.rows[0]?.deleted_at).not.toBeNull();
      expect(row.rows[0]?.delete_authority).toBe(WORKSPACE_DELETE_AUTHORITY.workspaceScan);
      expect(row.rows[0]?.current_version_id).toBe(versionId);
      expect(await Bun.file(join(ctx.root, workspacePath)).exists()).toBe(false);
    } finally {
      await cleanupPostgresContext(ctx);
    }
  });

  test("a complete project scan preserves upload ownership and restores a missing upload", async () => {
    const ctx = await createPostgresContext(pool, "project");
    const fileId = randomUUID();
    const versionId = randomUUID();
    const sourcePath = "complete-scan-upload.txt";
    const storagePath = `files/${fileId}/1/${sourcePath}`;
    const bytes = new TextEncoder().encode("durable complete-scan upload");
    const checksum = createHash("sha256").update(bytes).digest("hex");
    try {
      await ctx.pool.query(`UPDATE projects SET workspace_model_enabled = TRUE WHERE id = $1`, [ctx.projectId]);
      await ctx.storage.put(
        storagePath,
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        { contentType: "text/plain", sizeBytes: bytes.byteLength },
      );
      await ctx.pool.query(
        `INSERT INTO project_files (
           id, project_id, kind, name, mime_type, storage_path, size_bytes,
           upload_status, purpose, metadata
         ) VALUES ($1, $2, 'file', $3, 'text/plain', $4, $5, 'active', 'chat_attachment', $6::jsonb)`,
        [
          fileId,
          ctx.projectId,
          sourcePath,
          storagePath,
          bytes.byteLength,
          JSON.stringify({ source_kind: "agent_write", source_path: sourcePath }),
        ],
      );
      await ctx.pool.query(
        `INSERT INTO project_file_versions (
           id, file_id, version_number, storage_path, size_bytes, checksum_sha256, change_note
         ) VALUES ($1, $2, 1, $3, $4, $5, 'chat_attachment')`,
        [versionId, fileId, storagePath, bytes.byteLength, checksum],
      );
      await ctx.pool.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [fileId, versionId]);
      await writeFile(join(ctx.root, sourcePath), bytes);

      await syncWorkspaceToProjectFiles(ctx.pool, {
        taskId: ctx.taskId,
        sessionId: ctx.sessionA,
        cwdPath: ctx.root,
        sourceKind: "agent_write",
        storage: ctx.storage,
      });
      const afterRead = await ctx.pool.query<{ source_kind: string | null }>(
        `SELECT metadata ->> 'source_kind' AS source_kind FROM project_files WHERE id = $1`,
        [fileId],
      );
      expect(afterRead.rows[0]?.source_kind).toBe("chat_attachment");

      await unlink(join(ctx.root, sourcePath));
      const result = await syncWorkspaceToProjectFiles(ctx.pool, {
        taskId: ctx.taskId,
        sessionId: ctx.sessionA,
        cwdPath: ctx.root,
        sourceKind: "agent_write",
        storage: ctx.storage,
      });
      const row = await ctx.pool.query<{ deleted_at: string | null }>(
        `SELECT deleted_at FROM project_files WHERE id = $1`,
        [fileId],
      );

      expect(result.deletedPaths).toEqual([]);
      expect(result.unownedDeletionPaths).toEqual([sourcePath]);
      expect(result.restoredUnownedDeletionPaths).toEqual([sourcePath]);
      expect(row.rows[0]?.deleted_at).toBeNull();
      expect(await readFile(join(ctx.root, sourcePath), "utf8")).toBe("durable complete-scan upload");
    } finally {
      await cleanupPostgresContext(ctx);
    }
  });

  test("a complete scan repairs and restores an already-misclassified missing upload", async () => {
    const ctx = await createPostgresContext(pool, "project");
    const fileId = randomUUID();
    const versionId = randomUUID();
    const sourcePath = "misclassified-missing-upload.txt";
    const storagePath = `files/${fileId}/1/${sourcePath}`;
    const bytes = new TextEncoder().encode("durable misclassified upload");
    const checksum = createHash("sha256").update(bytes).digest("hex");
    try {
      await ctx.pool.query(`UPDATE projects SET workspace_model_enabled = TRUE WHERE id = $1`, [ctx.projectId]);
      await ctx.storage.put(
        storagePath,
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        { contentType: "text/plain", sizeBytes: bytes.byteLength },
      );
      await ctx.pool.query(
        `INSERT INTO project_files (
           id, project_id, kind, name, mime_type, storage_path, size_bytes,
           upload_status, purpose, metadata
         ) VALUES ($1, $2, 'file', $3, 'text/plain', $4, $5, 'active', 'chat_attachment', $6::jsonb)`,
        [
          fileId,
          ctx.projectId,
          sourcePath,
          storagePath,
          bytes.byteLength,
          JSON.stringify({ source_kind: "agent_write", source_path: sourcePath }),
        ],
      );
      await ctx.pool.query(
        `INSERT INTO project_file_versions (
           id, file_id, version_number, storage_path, size_bytes, checksum_sha256, change_note
         ) VALUES ($1, $2, 1, $3, $4, $5, 'chat_attachment')`,
        [versionId, fileId, storagePath, bytes.byteLength, checksum],
      );
      await ctx.pool.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [fileId, versionId]);
      await ctx.pool.query(
        `INSERT INTO project_workspace_rollout_state (
           project_id, operation_id, cohort_key, origin, state,
           quiesced_at, apply_started_at, applied_at, enabled_at
         ) VALUES ($1, $2, 'manual', 'migrated_project', 'enabled', NOW(), NOW(), NOW(), NOW())`,
        [ctx.projectId, randomUUID()],
      );

      const result = await syncWorkspaceToProjectFiles(ctx.pool, {
        taskId: ctx.taskId,
        sessionId: ctx.sessionA,
        cwdPath: ctx.root,
        sourceKind: "agent_write",
        storage: ctx.storage,
      });
      const row = await ctx.pool.query<{ deleted_at: string | null; source_kind: string | null }>(
        `SELECT deleted_at, metadata ->> 'source_kind' AS source_kind FROM project_files WHERE id = $1`,
        [fileId],
      );

      expect(result.deletedPaths).toEqual([]);
      expect(result.unownedDeletionPaths).toEqual([sourcePath]);
      expect(result.restoredUnownedDeletionPaths).toEqual([sourcePath]);
      expect(row.rows[0]).toEqual({ deleted_at: null, source_kind: "chat_attachment" });
      expect(await readFile(join(ctx.root, sourcePath), "utf8")).toBe("durable misclassified upload");
    } finally {
      await ctx.pool.query(`DELETE FROM project_workspace_rollout_state WHERE project_id = $1`, [ctx.projectId]);
      await cleanupPostgresContext(ctx);
    }
  });

  test("an unowned upload deletion without a current version fails instead of ghosting silently", async () => {
    // The row is `active`: it WAS durably projected and its version row is
    // gone (`current_version_id` is ON DELETE SET NULL). That is a real
    // durable-less user file and must fail loudly. A chat attachment that was
    // never projected at all — still 'pending' or 'failed' — is a different
    // population and is skipped instead; see
    // workspace-sync-chat-attachment-durability.db.test.ts (#2209).
    const ctx = await createPostgresContext(pool, "task");
    const fileId = randomUUID();
    const sourcePath = "orphaned-user-upload.txt";
    const workspacePath = `${PROJECT_FILE_UPLOADS_WORKSPACE_BUCKET}/${fileId}/${sourcePath}`;
    try {
      await ctx.pool.query(
        `INSERT INTO project_files (
           id, project_id, kind, name, mime_type, storage_path, size_bytes,
           upload_status, purpose, metadata
         ) VALUES ($1, $2, 'file', $3, 'text/plain', $4, 0, 'active', 'chat_attachment', $5::jsonb)`,
        [
          fileId,
          ctx.projectId,
          sourcePath,
          `files/${fileId}/orphaned/${sourcePath}`,
          JSON.stringify({ source_kind: "chat_attachment", source_path: sourcePath }),
        ],
      );
      await mkdir(join(ctx.root, dirname(workspacePath)), { recursive: true });
      await writeFile(join(ctx.root, workspacePath), "orphaned upload");
      await unlink(join(ctx.root, workspacePath));

      await expect(syncPostgres(ctx, ctx.sessionA, [{ path: workspacePath, deleted: true }])).rejects.toThrow(
        `User-uploaded workspace file has no verified durable version: ${workspacePath}`,
      );
      const row = await ctx.pool.query<{ deleted_at: string | null }>(
        `SELECT deleted_at FROM project_files WHERE id = $1`,
        [fileId],
      );
      expect(row.rows[0]?.deleted_at).toBeNull();
    } finally {
      await cleanupPostgresContext(ctx);
    }
  });

  test("a delete/recreate race keeps the recreated row active after both operations wait on its row lock", async () => {
    const ctx = await createPostgresContext(pool);
    const lockClient = await ctx.pool.connect();
    let lockOpen = false;
    try {
      await writePostgresFile(ctx, "shared.txt", "old");
      await syncPostgres(ctx, ctx.sessionA, [{ path: "shared.txt", deleted: false }]);
      await unlink(join(ctx.root, "shared.txt"));
      await writePostgresFile(ctx, "shared.txt", "recreated");
      const projection = await loadDurableProjection(ctx, "shared.txt");
      await lockClient.query("BEGIN");
      lockOpen = true;
      await lockClient.query(`SELECT id FROM project_files WHERE id = $1 FOR UPDATE`, [projection.id]);

      let signalDeleteLock!: () => void;
      const deleteLockStarted = new Promise<void>((resolve) => {
        signalDeleteLock = resolve;
      });
      let deletionSettled = false;
      const deletion = syncWorkspaceToProjectFiles(
        signalOnClientQuery(
          ctx.pool,
          (sql) => sql.includes("metadata ->> 'source_path' = ANY($3::text[])") && sql.includes("FOR UPDATE"),
          signalDeleteLock,
        ),
        postgresSyncInput(ctx, ctx.sessionA, [{ path: "shared.txt", deleted: true }]),
      ).finally(() => {
        deletionSettled = true;
      });
      await deleteLockStarted;

      let signalRecreateLock!: () => void;
      const recreateLockStarted = new Promise<void>((resolve) => {
        signalRecreateLock = resolve;
      });
      let recreationSettled = false;
      const recreation = syncWorkspaceToProjectFiles(
        signalOnClientQuery(
          ctx.pool,
          (sql) => sql.includes("SELECT id FROM project_files WHERE id = $1 FOR UPDATE"),
          signalRecreateLock,
        ),
        postgresSyncInput(ctx, ctx.sessionB, [{ path: "shared.txt", deleted: false }]),
      ).finally(() => {
        recreationSettled = true;
      });
      await recreateLockStarted;
      expect(deletionSettled).toBe(false);
      expect(recreationSettled).toBe(false);

      await lockClient.query("COMMIT");
      lockOpen = false;
      const [staleDelete] = await Promise.all([deletion, recreation]);

      const after = await loadDurableProjection(ctx, "shared.txt");
      expect(staleDelete.deletedPaths).toEqual([]);
      expect(after.deleted_at).toBeNull();
      expect(after.current_version_number).toBe(2);
      expect(after.version_count).toBe("2");
      expect(ctx.storage.text(after.current_storage_path as string)).toBe("recreated");
    } finally {
      if (lockOpen) await lockClient.query("ROLLBACK").catch(() => undefined);
      lockClient.release();
      await cleanupPostgresContext(ctx);
    }
  });

  test("two chats saving the same new file at once leave one file with both versions", async () => {
    // Two first inserts of one path (one chat's save, another's mid-turn site
    // tool) used to both miss the row and race to a 23505 unique violation.
    const ctx = await createPostgresContext(pool);
    const first = await ctx.pool.connect();
    const second = await ctx.pool.connect();
    const save = (client: typeof first, text: string) =>
      writeCanonicalProjectFileInTransaction(
        client,
        {
          teamId: ctx.teamId,
          projectId: ctx.projectId,
          path: "spring-menu.html",
          bytes: new TextEncoder().encode(text),
          mimeType: "text/html",
          metadata: { source_path: "spring-menu.html" },
        },
        ctx.storage,
      );
    try {
      await first.query("BEGIN");
      await second.query("BEGIN");
      await save(first, "<h1>Spring menu is here</h1>");
      const secondPid = (await second.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
      const secondSave = save(second, "<h1>Order ahead</h1>").then(async (result) => {
        await second.query("COMMIT");
        return result;
      });
      // Commit the first save only once the second is provably waiting on it.
      for (let attempt = 0; attempt < 100; attempt++) {
        const waiting = await ctx.pool.query<{ wait_event_type: string | null }>(
          `SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`,
          [secondPid],
        );
        if (waiting.rows[0]?.wait_event_type === "Lock") break;
        await Bun.sleep(20);
      }
      await first.query("COMMIT");
      await secondSave;

      const rows = await ctx.pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM project_files WHERE project_id = $1 AND deleted_at IS NULL`,
        [ctx.projectId],
      );
      const after = await loadDurableProjection(ctx, "spring-menu.html");
      expect(rows.rows[0]?.count).toBe("1");
      expect(after.version_count).toBe("2");
      expect(ctx.storage.text(after.current_storage_path as string)).toBe("<h1>Order ahead</h1>");
    } finally {
      await first.query("ROLLBACK").catch(() => undefined);
      await second.query("ROLLBACK").catch(() => undefined);
      first.release();
      second.release();
      await cleanupPostgresContext(ctx);
    }
  });

  test("a late write failure rolls the real file-version transaction back", async () => {
    const ctx = await createPostgresContext(pool);
    try {
      await writePostgresFile(ctx, "rollback.txt", "committed");
      await syncPostgres(ctx, ctx.sessionA, [{ path: "rollback.txt", deleted: false }]);
      const before = await loadDurableProjection(ctx, "rollback.txt");
      await writePostgresFile(ctx, "rollback.txt", "must roll back");

      await expect(
        syncWorkspaceToProjectFiles(
          failNextCurrentVersionUpdate(ctx.pool),
          postgresSyncInput(ctx, ctx.sessionB, [{ path: "rollback.txt", deleted: false }]),
        ),
      ).rejects.toThrow("contract rollback probe");

      const after = await loadDurableProjection(ctx, "rollback.txt");
      expect(after.current_version_number).toBe(1);
      expect(after.version_count).toBe("1");
      expect(after.current_storage_path).toBe(before.current_storage_path);
      expect(after.owner_session_id).toBe(ctx.sessionA);
      expect(ctx.storage.text(after.current_storage_path as string)).toBe("committed");
    } finally {
      await cleanupPostgresContext(ctx);
    }
  });
});

async function createPostgresContext(
  pool: PgPool,
  mode: "project" | "task" = "project",
): Promise<PostgresContractContext> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  const taskId = randomUUID();
  const otherTaskId = randomUUID();
  const sessionA = randomUUID();
  const sessionB = randomUUID();
  const parent = await mkdtemp(join(tmpdir(), "workspace-sync-postgres-contract-"));
  const root = mode === "project" ? join(parent, "projects", projectId) : join(parent, taskId);
  await mkdir(root, { recursive: true });
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'workspace-sync-contract', $2)`, [
    teamId,
    `workspace-sync-contract-${teamId}`,
  ]);
  await pool.query(
    `INSERT INTO users (id, email, password_hash, name, team_id)
     VALUES ($1, $2, 'x', 'workspace-sync-contract', $3)`,
    [userId, `workspace-sync-contract-${userId}@test.local`, teamId],
  );
  await pool.query(
    `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
     VALUES ($1, $2, 'workspace-sync-contract', $3, 'private', 'edit', $4)`,
    [projectId, teamId, `workspace-sync-contract-${projectId}`, userId],
  );
  await pool.query(
    `INSERT INTO tasks (id, title, team_id, created_by, project_id)
     VALUES ($1, 'workspace sync contract A', $3, $4, $5),
            ($2, 'workspace sync contract B', $3, $4, $5)`,
    [taskId, otherTaskId, teamId, userId, projectId],
  );
  return {
    parent,
    root,
    pool,
    storage: new MemoryStorage(),
    teamId,
    userId,
    projectId,
    taskId,
    otherTaskId,
    sessionA,
    sessionB,
  };
}

async function cleanupPostgresContext(ctx: PostgresContractContext): Promise<void> {
  await rm(ctx.parent, { recursive: true, force: true });
  await ctx.pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [[ctx.taskId, ctx.otherTaskId]]);
  await ctx.pool.query(`DELETE FROM users WHERE id = $1`, [ctx.userId]);
  await ctx.pool.query(`DELETE FROM teams WHERE id = $1`, [ctx.teamId]);
}

async function writePostgresFile(ctx: PostgresContractContext, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(ctx.root, path)), { recursive: true });
  await writeFile(join(ctx.root, path), content, "utf8");
}

function postgresSyncInput(
  ctx: PostgresContractContext,
  sessionId: string,
  touchedFiles: NonNullable<WorkspaceSyncInput["touchedFiles"]>,
): WorkspaceSyncInput {
  return {
    taskId: ctx.taskId,
    sessionId,
    cwdPath: ctx.root,
    sourceKind: "agent_write",
    storage: ctx.storage,
    allowEmpty: true,
    touchedFiles,
  };
}

async function syncPostgres(
  ctx: PostgresContractContext,
  sessionId: string,
  touchedFiles: NonNullable<WorkspaceSyncInput["touchedFiles"]>,
): Promise<WorkspaceSyncResult> {
  return syncWorkspaceToProjectFiles(ctx.pool, postgresSyncInput(ctx, sessionId, touchedFiles));
}

async function loadDurableProjection(ctx: PostgresContractContext, path: string): Promise<DurableFileProjection> {
  const result = await ctx.pool.query<DurableFileProjection>(
    `SELECT pf.id,
            pf.metadata ->> 'source_path' AS source_path,
            pf.metadata ->> 'task_id' AS owner_task_id,
            pf.metadata ->> 'session_id' AS owner_session_id,
            pf.deleted_at,
            current.version_number AS current_version_number,
            current.storage_path AS current_storage_path,
            COUNT(versions.id)::text AS version_count
       FROM project_files pf
       LEFT JOIN project_file_versions current ON current.id = pf.current_version_id
       LEFT JOIN project_file_versions versions ON versions.file_id = pf.id
      WHERE pf.project_id = $1
        AND pf.metadata ->> 'source_path' = $2
      GROUP BY pf.id, current.version_number, current.storage_path
      ORDER BY pf.updated_at DESC
      LIMIT 1`,
    [ctx.projectId, path],
  );
  const projection = result.rows[0];
  if (!projection) throw new Error(`missing PostgreSQL projection: ${path}`);
  return projection;
}

function failNextCurrentVersionUpdate(pool: PgPool): PgPool {
  return {
    query: pool.query.bind(pool),
    async connect() {
      const client = await pool.connect();
      let failed = false;
      return {
        async query(...args: Parameters<TestPgClient["query"]>) {
          const sql = String(args[0]);
          if (!failed && sql.includes("UPDATE project_files SET storage_path")) {
            failed = true;
            throw new Error("contract rollback probe");
          }
          return client.query(...args);
        },
        release: () => client.release(),
      } as TestPgClient;
    },
  } as PgPool;
}

function signalOnClientQuery(pool: PgPool, matches: (sql: string) => boolean, signal: () => void): PgPool {
  return {
    query: pool.query.bind(pool),
    async connect() {
      const client = await pool.connect();
      let signaled = false;
      return {
        async query(...args: Parameters<TestPgClient["query"]>) {
          const sql = String(args[0]);
          if (!signaled && matches(sql)) {
            signaled = true;
            signal();
          }
          return client.query(...args);
        },
        release: () => client.release(),
      } as TestPgClient;
    },
  } as PgPool;
}
