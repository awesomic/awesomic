import { createHash } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { isStorageObjectNotFoundError } from "./storage-object-not-found.ts";

export const WORKSPACE_ROLLOUT_MAX_ENTRIES = 20_000;
export const WORKSPACE_ROLLOUT_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
export const WORKSPACE_ROLLOUT_MAX_FILE_BYTES = 256 * 1024 * 1024;
export const WORKSPACE_ROLLOUT_MAX_TRAVERSAL_STEPS = 200_000;
export const WORKSPACE_ROLLOUT_MAX_TRAVERSAL_MS = 30_000;

export interface WorkspaceRolloutLimits {
  maxEntries: number;
  maxTotalBytes: number;
  maxFileBytes: number;
  maxTraversalSteps: number;
  maxTraversalMs: number;
}

export const DEFAULT_WORKSPACE_ROLLOUT_LIMITS: WorkspaceRolloutLimits = {
  maxEntries: WORKSPACE_ROLLOUT_MAX_ENTRIES,
  maxTotalBytes: WORKSPACE_ROLLOUT_MAX_TOTAL_BYTES,
  maxFileBytes: WORKSPACE_ROLLOUT_MAX_FILE_BYTES,
  maxTraversalSteps: WORKSPACE_ROLLOUT_MAX_TRAVERSAL_STEPS,
  maxTraversalMs: WORKSPACE_ROLLOUT_MAX_TRAVERSAL_MS,
};

interface ProjectFolderProjectionRow {
  id: string;
  project_id: string;
  parent_folder_id: string | null;
  name: string;
  deleted_at: Date | string | null;
}

interface ProjectFileProjectionRow {
  id: string;
  project_id: string;
  parent_folder_id: string | null;
  kind: string;
  name: string;
  size_bytes: number | string | null;
  storage_path: string | null;
  external_url: string | null;
  checksum_sha256: string | null;
}

interface WorkspaceProjectProjectionEntryBase {
  sourceKind: "project_folder" | "project_file";
  sourceId: string;
  sourceRelativePath: string;
  destinationRelativePath: string;
  mode: number;
}

/**
 * A directory entry either mirrors a real `project_folders` row or is derived
 * from a slash-bearing `project_files.name`: rows written before PR #1202, and
 * generated media that still lands as `images/<file>` with no folder row, keep
 * the whole workspace-relative path in `name`. Derived parents must be explicit
 * entries — `apply` creates missing parents implicitly, and rollback only
 * removes directories it holds a receipt for, so an implicit parent would leave
 * the target tree drifted from its restored fingerprint.
 *
 * A derived parent carries `sourceKind: "project_folder"` with the owning
 * `project_files.id` as `sourceId`: migration 194 pins the receipt's
 * `source_kind` to `('project_folder', 'project_file', 'legacy_task')`, and a
 * directory receipt must not claim to be a file. Widening that CHECK is a
 * schema change and deliberately out of scope here.
 */
export interface WorkspaceProjectFolderProjectionEntry extends WorkspaceProjectProjectionEntryBase {
  entryKind: "directory";
  sourceKind: "project_folder";
}

/**
 * Sufficient to re-stream the file's bytes at apply time without retaining
 * them here. The projection never holds file bytes in memory (§ rollout
 * streaming) — only this narrow descriptor plus the sha256/sizeBytes computed
 * while streaming through the hash once.
 */
export type WorkspaceProjectFileSource =
  | { kind: "link"; externalUrl: string }
  | { kind: "stored"; storagePath: string };

export interface WorkspaceProjectFileProjectionEntry extends WorkspaceProjectProjectionEntryBase {
  entryKind: "file";
  sourceKind: "project_file";
  source: WorkspaceProjectFileSource;
  sha256: string;
  sizeBytes: number;
}

export type WorkspaceProjectProjectionEntry =
  | WorkspaceProjectFolderProjectionEntry
  | WorkspaceProjectFileProjectionEntry;

/**
 * A source row whose storage object cannot be read at all: the row itself is
 * already broken (undownloadable) before this rollout ever ran. Copying it is
 * impossible, so the projection excludes it from `entries` and reports it here
 * instead of aborting the whole project. Contrast with `STORAGE_SIZE_MISMATCH`
 * / `STORAGE_HASH_MISMATCH`, where bytes exist but are wrong — those still
 * abort the projection (§4 gotcha: don't relabel "object missing" as "size
 * mismatch", and don't silently skip real corruption).
 */
export const PROJECTION_SKIP_REASON_STORAGE_OBJECT_MISSING = "STORAGE_OBJECT_MISSING" as const;
export const PROJECTION_SKIP_REASON_INVALID_FILE_SIZE = "INVALID_FILE_SIZE" as const;
export const PROJECTION_SKIP_REASON_STORAGE_PATH_MISSING = "STORAGE_PATH_MISSING" as const;

export type WorkspaceProjectProjectionSkipReason =
  | typeof PROJECTION_SKIP_REASON_STORAGE_OBJECT_MISSING
  | typeof PROJECTION_SKIP_REASON_INVALID_FILE_SIZE
  | typeof PROJECTION_SKIP_REASON_STORAGE_PATH_MISSING;

export interface WorkspaceProjectProjectionSkippedEntry {
  sourceId: string;
  sourceRelativePath: string;
  reason: WorkspaceProjectProjectionSkipReason;
}

export interface WorkspaceProjectFilesProjectionResult {
  entries: WorkspaceProjectProjectionEntry[];
  skipped: WorkspaceProjectProjectionSkippedEntry[];
}

/** Internal control-flow signal: this source row is unreadable but safely skippable. */
class ProjectionSkippableError extends Error {
  readonly reason: WorkspaceProjectProjectionSkipReason;
  constructor(reason: WorkspaceProjectProjectionSkipReason) {
    super(`PROJECT_WORKSPACE_ROLLOUT_${reason}`);
    this.reason = reason;
  }
}

export async function loadWorkspaceProjectFilesProjection(
  pool: Pick<PgPool, "query">,
  storage: StorageDriver,
  projectId: string,
  limits: WorkspaceRolloutLimits = DEFAULT_WORKSPACE_ROLLOUT_LIMITS,
): Promise<WorkspaceProjectFilesProjectionResult> {
  const startedAt = Date.now();
  const deadlineAt = startedAt + limits.maxTraversalMs;
  let steps = 0;
  const tick = () => {
    steps++;
    if (steps > limits.maxTraversalSteps) throw projectionError("TRAVERSAL_STEPS_EXCEEDED");
    if (Date.now() - startedAt > limits.maxTraversalMs) throw projectionError("TRAVERSAL_TIME_EXCEEDED");
  };
  const [foldersResult, filesResult] = await Promise.all([
    pool.query<ProjectFolderProjectionRow>(
      `SELECT id, project_id, parent_folder_id, name, deleted_at
         FROM project_folders
        WHERE project_id = $1
           OR id IN (
                SELECT parent_folder_id FROM project_files
                 WHERE project_id = $1 AND parent_folder_id IS NOT NULL
                UNION
                SELECT parent_folder_id FROM project_folders
                 WHERE project_id = $1 AND parent_folder_id IS NOT NULL
              )`,
      [projectId],
    ),
    pool.query<ProjectFileProjectionRow>(
      `SELECT pf.id, pf.project_id, pf.parent_folder_id, pf.kind, pf.name, pf.size_bytes,
              pf.storage_path, pf.external_url, pfv.checksum_sha256
         FROM project_files pf
         LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
        WHERE pf.project_id = $1
          AND pf.deleted_at IS NULL
          AND pf.upload_status = 'active'
        ORDER BY pf.id`,
      [projectId],
    ),
  ]);
  const folders = new Map(foldersResult.rows.map((row) => [row.id, row]));
  const pathByFolder = new Map<string, string>();
  // Walks up to the first resolved ancestor (or the root) in a loop, not by
  // recursion: with no depth cap, a chain tens of thousands of folders deep would
  // overflow the call stack before `tick()` could stop the walk.
  const resolveFolderPath = (folderId: string): string => {
    const chain: ProjectFolderProjectionRow[] = [];
    const visiting = new Set<string>();
    let path = "";
    for (let id: string | null = folderId; id !== null; ) {
      tick();
      const cached = pathByFolder.get(id);
      if (cached) {
        path = cached;
        break;
      }
      const folder = folders.get(id);
      if (!folder) throw projectionError("ORPHAN_FOLDER");
      if (folder.project_id !== projectId) throw projectionError("CROSS_PROJECT_FOLDER");
      if (folder.deleted_at !== null) throw projectionError("DELETED_FOLDER");
      assertSafePathSegment(folder.name);
      if (visiting.has(id)) throw projectionError("FOLDER_CYCLE");
      visiting.add(id);
      chain.push(folder);
      id = folder.parent_folder_id;
    }
    for (const folder of chain.reverse()) {
      path = path ? `${path}/${folder.name}` : folder.name;
      pathByFolder.set(folder.id, path);
    }
    return path;
  };

  const activeFolders = foldersResult.rows.filter((row) => row.project_id === projectId && row.deleted_at === null);
  if (activeFolders.length + filesResult.rows.length > limits.maxEntries) {
    throw projectionError("ENTRY_COUNT_EXCEEDED");
  }
  const output: WorkspaceProjectProjectionEntry[] = [];
  const directoryPaths = new Set<string>();
  for (const row of activeFolders) {
    tick();
    const path = resolveFolderPath(row.id);
    directoryPaths.add(path);
    output.push({
      entryKind: "directory",
      sourceKind: "project_folder",
      sourceId: row.id,
      sourceRelativePath: path,
      destinationRelativePath: path,
      mode: 0o700,
    });
  }
  let totalBytes = 0;
  const skipped: WorkspaceProjectProjectionSkippedEntry[] = [];
  for (const row of filesResult.rows) {
    tick();
    if (row.project_id !== projectId) throw projectionError("CROSS_PROJECT_FILE");
    const nameSegments = row.name.split("/");
    for (const segment of nameSegments) assertSafePathSegment(segment);
    const folderPath = row.parent_folder_id ? resolveFolderPath(row.parent_folder_id) : null;
    const path = folderPath ? `${folderPath}/${row.name}` : row.name;

    // Compute (but do not yet commit) the derived parent chain. A row whose
    // bytes turn out to be unreadable is skipped below, and a directory that
    // exists only to hold a skipped file must never be committed as an empty
    // derived parent — so registration is deferred until the read succeeds.
    const pendingDirs: string[] = [];
    for (let index = 1; index < nameSegments.length; index++) {
      tick();
      const prefix = nameSegments.slice(0, index).join("/");
      const derived = folderPath ? `${folderPath}/${prefix}` : prefix;
      if (directoryPaths.has(derived)) continue;
      pendingDirs.push(derived);
    }
    if (output.length + pendingDirs.length >= limits.maxEntries) throw projectionError("ENTRY_COUNT_EXCEEDED");

    let projected: ProjectedFileSource;
    try {
      projected = await projectFileSource(storage, row, limits.maxFileBytes, deadlineAt, tick);
    } catch (error) {
      if (error instanceof ProjectionSkippableError) {
        skipped.push({ sourceId: row.id, sourceRelativePath: path, reason: error.reason });
        continue;
      }
      throw error;
    }

    for (const derived of pendingDirs) {
      directoryPaths.add(derived);
      output.push({
        entryKind: "directory",
        sourceKind: "project_folder",
        sourceId: row.id,
        sourceRelativePath: derived,
        destinationRelativePath: derived,
        mode: 0o700,
      });
    }
    totalBytes += projected.sizeBytes;
    if (totalBytes > limits.maxTotalBytes) throw projectionError("TOTAL_BYTES_EXCEEDED");
    output.push({
      entryKind: "file",
      sourceKind: "project_file",
      sourceId: row.id,
      sourceRelativePath: path,
      destinationRelativePath: path,
      source: projected.source,
      sha256: projected.sha256,
      sizeBytes: projected.sizeBytes,
      mode: 0o600,
    });
  }
  assertProjectionPaths(output);
  return {
    entries: output.sort((left, right) =>
      stablePathCompare(left.destinationRelativePath, right.destinationRelativePath),
    ),
    skipped: skipped.sort(
      (left, right) =>
        stablePathCompare(left.sourceRelativePath, right.sourceRelativePath) ||
        stablePathCompare(left.sourceId, right.sourceId),
    ),
  };
}

interface ProjectedFileSource {
  source: WorkspaceProjectFileSource;
  sha256: string;
  sizeBytes: number;
}

/**
 * Computes the exact hash/size the same way `readProjectFileBytes` did, but
 * streams through the hash instead of retaining bytes — apply re-streams the
 * object from `source` later instead of reusing a buffer held here.
 */
async function projectFileSource(
  storage: StorageDriver,
  row: ProjectFileProjectionRow,
  maxFileBytes: number,
  deadlineAt: number,
  tick: () => void,
): Promise<ProjectedFileSource> {
  if (row.kind === "link") {
    if (!row.external_url) throw projectionError("LINK_URL_MISSING");
    const bytes = Buffer.from(row.external_url, "utf8");
    if (bytes.byteLength > maxFileBytes) throw projectionError("FILE_BYTES_EXCEEDED");
    return {
      source: { kind: "link", externalUrl: row.external_url },
      sha256: sha256(bytes),
      sizeBytes: bytes.byteLength,
    };
  }
  if (!row.storage_path) throw new ProjectionSkippableError(PROJECTION_SKIP_REASON_STORAGE_PATH_MISSING);
  const declaredSize = parseSize(row.size_bytes);
  if (declaredSize > maxFileBytes) throw projectionError("FILE_BYTES_EXCEEDED");
  const head = await awaitBeforeProjectionDeadline(storage.head(row.storage_path), deadlineAt);
  if (!head) throw new ProjectionSkippableError(PROJECTION_SKIP_REASON_STORAGE_OBJECT_MISSING);
  // The object exists but its declared size disagrees: bytes are present and
  // wrong, not absent. That is corruption/drift, not a missing-object case,
  // and must keep aborting the whole projection (never silently skipped).
  if (head.size !== declaredSize) throw projectionError("STORAGE_SIZE_MISMATCH");
  if (row.checksum_sha256 && row.checksum_sha256 !== head.etag) throw projectionError("STORAGE_HASH_MISMATCH");
  // HEAD said the object was there, but the read is a second, later round trip.
  // A storage sweep or any concurrent delete can remove the object inside that
  // window, and on LocalDisk the miss cannot surface any earlier: getStream()
  // resolves for a missing path and only the first read() raises ENOENT.
  // A verified not-found here is the same dead row HEAD would have reported, so
  // it is skippable. Every other failure still aborts the whole projection.
  let digest: string;
  let sizeBytes: number;
  try {
    const stream = await awaitBeforeProjectionDeadline(storage.getStream(row.storage_path), deadlineAt);
    ({ sha256: digest, sizeBytes } = await hashStreamBounded(stream, maxFileBytes, deadlineAt, tick));
  } catch (error) {
    if (isStorageObjectNotFoundError(error)) {
      throw new ProjectionSkippableError(PROJECTION_SKIP_REASON_STORAGE_OBJECT_MISSING);
    }
    throw error;
  }
  if (sizeBytes !== declaredSize) throw projectionError("STORAGE_SIZE_MISMATCH");
  if (row.checksum_sha256 && digest !== row.checksum_sha256) throw projectionError("STORAGE_HASH_MISMATCH");
  return { source: { kind: "stored", storagePath: row.storage_path }, sha256: digest, sizeBytes };
}

/** Hashes and counts a stream without retaining any chunk past this call. */
async function hashStreamBounded(
  stream: ReadableStream,
  maxBytes: number,
  deadlineAt: number,
  tick: () => void,
): Promise<{ sha256: string; sizeBytes: number }> {
  const reader = stream.getReader();
  const hash = createHash("sha256");
  let total = 0;
  while (true) {
    tick();
    const { done, value } = await awaitBeforeProjectionDeadline(reader.read(), deadlineAt, () => {
      void reader.cancel().catch(() => undefined);
    });
    if (done) return { sha256: hash.digest("hex"), sizeBytes: total };
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw projectionError("FILE_BYTES_EXCEEDED");
    }
    hash.update(value);
  }
}

/**
 * Bounds one awaited storage operation by the traversal deadline. When the
 * deadline wins the race, `onTimeout` runs (cancelling any in-flight stream
 * reader) and the caller sees `TRAVERSAL_TIME_EXCEEDED` at the deadline rather
 * than after a slow or hung storage call completes.
 */
async function awaitBeforeProjectionDeadline<T>(
  operation: Promise<T>,
  deadlineAt: number,
  onTimeout?: () => void,
): Promise<T> {
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) {
    onTimeout?.();
    throw projectionError("TRAVERSAL_TIME_EXCEEDED");
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      // Reject before cancelling: cancelling an in-flight stream read resolves
      // that read (`{ done: true }`), which would otherwise win the race and
      // masquerade as a clean short read. Rejecting first makes the deadline
      // settle the race; `onTimeout` still cancels the underlying source.
      reject(projectionError("TRAVERSAL_TIME_EXCEEDED"));
      onTimeout?.();
    }, remainingMs);
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function parseSize(value: number | string | null): number {
  const size = typeof value === "string" ? Number(value) : value;
  if (size === null || !Number.isSafeInteger(size) || size < 0) {
    throw new ProjectionSkippableError(PROJECTION_SKIP_REASON_INVALID_FILE_SIZE);
  }
  return size;
}

/**
 * The one segment rule a durable project path must pass. Workspace sync admits
 * a file into Files with it, so nothing it stores can later fail this
 * projection and stop every chat in the project.
 */
export function isSafePathSegment(segment: string): boolean {
  return !!segment && segment !== "." && segment !== ".." && !/[\\/\0]/.test(segment);
}

export function assertSafePathSegment(segment: string): void {
  if (!isSafePathSegment(segment)) {
    throw projectionError("UNSAFE_PATH", `rejected path segment ${JSON.stringify(segment)}`);
  }
}

/**
 * The one spelling two project paths share when Files treats them as the same
 * file: NFC, then locale-aware lowercase. Every case-insensitive path match
 * against Files (projection authority, recovery history lookup) goes through it.
 */
export function foldProjectPath(path: string): string {
  return path.normalize("NFC").toLocaleLowerCase("en-US");
}

export function assertCaseUniquePath(path: string, authority: Map<string, string>): void {
  const folded = foldProjectPath(path);
  const existing = authority.get(folded);
  if (existing) throw projectionError(existing === path ? "DUPLICATE_DESTINATION" : "CASE_COLLISION");
  authority.set(folded, path);
}

interface ProjectionPathAuthority {
  path: string;
  kind: "directory" | "file";
  explicit: boolean;
}

/** Validates exact, case-folded, and file-vs-directory collisions at every component. */
export function assertProjectionPaths(entries: readonly WorkspaceProjectProjectionEntry[]): void {
  const authority = new Map<string, ProjectionPathAuthority>();
  for (const entry of entries) {
    const full = entry.destinationRelativePath;
    // Leaf first, then up to the first prefix already recorded: a recorded
    // path's ancestors were recorded with it, so a deep chain is not re-walked
    // from the root for every entry.
    for (let end = full.length, isLeaf = true; end > 0; end = full.lastIndexOf("/", end - 1), isLeaf = false) {
      const path = full.slice(0, end);
      const folded = foldProjectPath(path);
      const kind = isLeaf ? entry.entryKind : "directory";
      const existing = authority.get(folded);
      if (!existing) {
        authority.set(folded, { path, kind, explicit: isLeaf });
        continue;
      }
      if (existing.path !== path) throw projectionError("CASE_COLLISION");
      if (existing.kind !== kind) throw projectionError("PATH_TYPE_COLLISION");
      if (isLeaf && existing.explicit) throw projectionError("DUPLICATE_DESTINATION");
      if (isLeaf) existing.explicit = true;
      break;
    }
  }
}

export function sha256(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** ICU/host-locale-independent ordering for durable manifests and hashes. */
export function stablePathCompare(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

/**
 * The message stays the bare wire-visible code (callers and tests match on it);
 * `detail` rides on `cause` so `formatErrorChain` prints the offending value
 * instead of a stage name with no reason (AGENTS.md § Conditional gotchas, §7).
 */
function projectionError(code: string, detail?: string): Error {
  const message = `PROJECT_WORKSPACE_ROLLOUT_${code}`;
  return detail ? new Error(message, { cause: new Error(detail) }) : new Error(message);
}
