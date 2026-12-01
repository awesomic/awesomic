import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { PoolClient } from "pg";
import {
  assertDirectoryChildBinding,
  DIRECTORY_OPEN_FLAGS,
  type DirectoryIdentity,
  openDirectoryPathAt,
  readFileAtBoundedResult,
  replaceFileInDirectoryIfBound,
  replaceFileInDirectoryIfBoundWithIdentity,
  writeFileExclusiveInDirectoryAt,
} from "@/agent/directory-fd.ts";
import { resolveProjectWorkspacePath } from "@/agent/workspace.ts";
import { readWorkspaceDeleteAuthority, WORKSPACE_DELETE_AUTHORITY } from "@/agent/workspace-deletion-contract.ts";
import { GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES, maxWorkspaceFileBytes } from "@/agent/workspace-file-limits.ts";
import {
  CanonicalProjectFileVersionConflictError,
  type CanonicalProjectFileWriteInput,
  loadExistingProjectFile,
  writeCanonicalProjectFileInTransaction,
} from "@/agent/workspace-sync.ts";
import type { PgPool } from "@/db/pool.ts";
import { isProjectFilesWriteOnDrive, openFilesWrite } from "@/project-files/drive-write-through.ts";
import { projectTreeRuntimeTurnLockId, tryAcquireRuntimeTurnLock } from "@/queue/runtime-turn-lock.ts";
import { ForbiddenError, isValidUUID, ValidationError, WorkerError } from "@/shared/index.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { assertProjectWorkspaceRolloutAdmissionAllowed } from "@/workspace-rollout/workspace-project-rollout-state.ts";

export const VIDEO_SOURCE_RECEIPT_HEADER = "X-Video-Source-Receipt";
export const VIDEO_COMPOSITION_PATH = "video/composition.json";
export const VIDEO_COMPOSITION_MAX_BYTES = 1_000_000;
export interface VideoExportSourceReceipt {
  composition_version_id: string;
  assets: { file_id: string; version_id: string }[];
  expected_version_id: string | null;
}
export interface CanonicalProjectWorkspaceWriteInput extends Omit<CanonicalProjectFileWriteInput, "expectedVersionId"> {
  expectedVersionId: string | null;
  sourceReceipt?: VideoExportSourceReceipt;
}
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const uuid = (value: unknown): value is string => typeof value === "string" && isValidUUID(value);

export function parseVideoExportSourceReceipt(raw: string | null): VideoExportSourceReceipt {
  if (!raw || raw.length > 16_384) throw new ValidationError("A bounded video source receipt is required");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ValidationError("Invalid video source receipt JSON");
  }
  if (
    !record(value) ||
    !uuid(value.composition_version_id) ||
    !(value.expected_version_id === null || uuid(value.expected_version_id)) ||
    !Array.isArray(value.assets) ||
    value.assets.some((asset) => !record(asset) || !uuid(asset.file_id) || !uuid(asset.version_id)) ||
    new Set(value.assets.map((asset) => asset.file_id)).size !== value.assets.length
  ) {
    throw new ValidationError("Invalid video source receipt versions");
  }
  return {
    composition_version_id: value.composition_version_id,
    assets: value.assets.map((asset) => ({ file_id: asset.file_id, version_id: asset.version_id })),
    expected_version_id: value.expected_version_id,
  };
}

export function assertCanonicalWorkspaceBaseline(bytes: Uint8Array | null, checksum: string | null): void {
  if (bytes !== null && (checksum === null || hash(bytes) !== checksum)) {
    throw new WorkerError(
      "The workspace differs from the saved project file; its bytes were preserved",
      "PROJECT_WORKSPACE_WRITE_DIVERGED",
      409,
    );
  }
}

function unsupportedSource(): never {
  throw new WorkerError(
    "Import every referenced asset and save the composition before exporting",
    "VIDEO_EXPORT_SOURCE_UNSUPPORTED",
    409,
  );
}

/** The saved timeline, not the caller's receipt, determines the full required source set. */
export function referencedVideoSourceVersions(document: unknown): Map<string, string> {
  if (!record(document) || !record(document.composition)) return unsupportedSource();
  const state = document.composition;
  if (!record(state.assets) || !record(state.items) || !Array.isArray(state.tracks)) return unsupportedSource();
  const sources = new Map<string, string>();
  for (const track of state.tracks) {
    if (!record(track) || !Array.isArray(track.items)) return unsupportedSource();
    for (const itemId of track.items) {
      const item = typeof itemId === "string" ? state.items[itemId] : undefined;
      if (!record(item)) return unsupportedSource();
      if (!("assetId" in item)) continue;
      const asset = typeof item.assetId === "string" ? state.assets[item.assetId] : undefined;
      if (!record(asset)) return unsupportedSource();
      if (item.type === "captions" && asset.type === "caption" && Array.isArray(asset.captions)) continue;
      if (typeof asset.remoteUrl !== "string") return unsupportedSource();
      // Persisted canonical playback URLs are relative. External/unversioned media
      // cannot substantiate an immutable render receipt and must first be imported.
      if (!asset.remoteUrl.startsWith("/api/files/")) return unsupportedSource();
      const url = new URL(asset.remoteUrl, "http://video-source.invalid");
      const match = /^\/api\/files\/([^/]+)\/stream$/.exec(url.pathname);
      const version = url.searchParams.get("video_version");
      if (!match || !uuid(match[1]) || !uuid(version) || url.searchParams.getAll("video_version").length !== 1)
        return unsupportedSource();
      const prior = sources.get(match[1]);
      if (prior && prior !== version) return unsupportedSource();
      sources.set(match[1], version);
    }
  }
  return sources;
}

async function validateExportSources(
  client: PoolClient,
  projectId: string,
  receipt: VideoExportSourceReceipt,
  storage: StorageDriver,
): Promise<void> {
  const composition = await loadExistingProjectFile(client, projectId, VIDEO_COMPOSITION_PATH);
  if (
    !composition ||
    composition.deleted_at ||
    composition.upload_status !== "active" ||
    composition.current_version_id !== receipt.composition_version_id ||
    !composition.current_storage_path
  ) {
    throw new CanonicalProjectFileVersionConflictError();
  }
  const rows = await client.query<{
    id: string;
    current_version_id: string | null;
    deleted_at: unknown;
    upload_status: string;
  }>(
    `SELECT id, current_version_id, deleted_at, upload_status FROM project_files WHERE project_id = $1 AND id = ANY($2::uuid[]) AND private_chat_id IS NULL ORDER BY id FOR UPDATE`,
    [projectId, [composition.id, ...receipt.assets.map((asset) => asset.file_id)]],
  );
  const locked = new Map(rows.rows.map((row) => [row.id, row]));
  if (
    locked.get(composition.id)?.deleted_at ||
    locked.get(composition.id)?.upload_status !== "active" ||
    locked.get(composition.id)?.current_version_id !== receipt.composition_version_id
  )
    throw new CanonicalProjectFileVersionConflictError();
  const stream = await storage.getStream(composition.current_storage_path);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > VIDEO_COMPOSITION_MAX_BYTES) return unsupportedSource();
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  let document: unknown;
  try {
    document = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return unsupportedSource();
  }
  const expected = referencedVideoSourceVersions(document);
  if (expected.size !== receipt.assets.length) return unsupportedSource();
  for (const asset of receipt.assets) {
    if (expected.get(asset.file_id) !== asset.version_id) return unsupportedSource();
    const row = locked.get(asset.file_id);
    if (!row || row.deleted_at || row.upload_status !== "active" || row.current_version_id !== asset.version_id)
      throw new CanonicalProjectFileVersionConflictError();
  }
}

/** Manual video writes own the same project lease as turns, never a generation worker's parent lease.
 * Filesystem and PostgreSQL are not one crash-atomic resource: uncertain COMMIT keeps bytes;
 * a crash before COMMIT leaves a detectable divergence rather than silently overwriting it.
 */
export async function writeCanonicalProjectWorkspaceFile(
  pool: PgPool,
  input: CanonicalProjectWorkspaceWriteInput,
  storage?: StorageDriver,
) {
  if (
    !uuid(input.projectId) ||
    !uuid(input.teamId) ||
    !(input.expectedVersionId === null || uuid(input.expectedVersionId))
  )
    throw new ValidationError("Invalid project write identity");
  if (
    !input.path.startsWith("video/") ||
    input.path
      .split("/")
      .some((part) => !part || part === "." || part === ".." || part.includes("\\") || /\p{Cc}/u.test(part))
  )
    throw new ValidationError("Invalid video file path");
  const maxBytes = maxWorkspaceFileBytes(input);
  if (!input.bytes.byteLength || input.bytes.byteLength > maxBytes)
    throw new ValidationError("Video file exceeds workspace byte limits or is empty");
  // Opened before any lock: the bootstrap and the wake refresh run on other
  // connections. Declared outside the try, so the per-path refresh on dispose
  // runs after ROLLBACK or COMMIT and the lock release, never under them.
  await using filesWrite = await openFilesWrite(input.projectId);
  const drive = filesWrite.drive;
  // Before its first bootstrap a Drive project still has Files as its truth; its host folder is never the tree.
  const onDrive = drive !== null || (await isProjectFilesWriteOnDrive(input.projectId));
  const lock = await tryAcquireRuntimeTurnLock({
    connect: () => pool.connect(),
    serverId: projectTreeRuntimeTurnLockId(input.projectId),
  });
  if (lock.status === "busy")
    throw new WorkerError(
      "Wait for the active project turn to finish before saving",
      "PROJECT_WORKSPACE_WRITE_BUSY",
      409,
    );
  const resolvedStorage = storage ?? getStorageDriver();
  // Up to 100 MB move into a hidden Drive temp before the row locks below; only the rename runs under them.
  let staged = drive
    ? await drive
        .stageBytes({ path: input.path, bytes: input.bytes, teamId: input.teamId, storage: resolvedStorage })
        .catch(async (error) => {
          await lock.lease.release();
          throw error;
        })
    : null;
  let client: PoolClient | undefined;
  const descriptors: number[] = [];
  const bindings: { parent: number; name: string; identity: DirectoryIdentity }[] = [];
  let commitStarted = false;
  let committed = false;
  let candidateWriteStarted = false;
  let candidate: DirectoryIdentity | null = null;
  let parentFd: number | undefined;
  let original: Buffer | null = null;
  const fileName = basename(input.path);
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    // Existing sync producers take KEY SHARE here: UPDATE also serializes first creation.
    const project = await client.query<{ team_id: string; workspace_model_enabled: boolean }>(
      `SELECT team_id, workspace_model_enabled FROM projects WHERE id = $1 FOR UPDATE`,
      [input.projectId],
    );
    if (project.rows[0]?.team_id !== input.teamId) throw new ForbiddenError("Project belongs to another team");
    await assertProjectWorkspaceRolloutAdmissionAllowed(client, input.projectId);
    if (!project.rows[0].workspace_model_enabled)
      throw new WorkerError(
        "Manual video writes require a shared project workspace",
        "PROJECT_WORKSPACE_WRITE_UNAVAILABLE",
        409,
      );
    const cwd = resolveProjectWorkspacePath(input.projectId);
    // The session-file API holds these rows while writing without the project lease.
    // Checkpoint restore claims running before writing without either held lock.
    // Retain both fences until those existing producers share project ownership.
    const sessions = await client.query<{ cwd_path: string | null; status: string }>(
      `SELECT s.cwd_path, s.status FROM agent_sessions s JOIN tasks t ON t.id = s.task_id WHERE t.project_id = $1 FOR UPDATE OF s`,
      [input.projectId],
    );
    if (
      sessions.rows.some(
        (session) => !["idle", "awaiting_user", "interrupted", "error", "archived"].includes(session.status),
      )
    )
      throw new WorkerError("Wait for project sessions to settle before saving", "PROJECT_WORKSPACE_WRITE_BUSY", 409);
    if (sessions.rows.some((session) => session.cwd_path !== null && session.cwd_path !== cwd))
      throw new WorkerError(
        "This project retains a task workspace; its bytes were preserved",
        "PROJECT_WORKSPACE_WRITE_UNAVAILABLE",
        409,
      );
    const found = await loadExistingProjectFile(client, input.projectId, input.path);
    // Only an explicit absent write may re-create a scan-deleted leaf. The
    // projector still owns revival; user/unknown deletion authority stays closed.
    const existing =
      found?.deleted_at &&
      input.expectedVersionId === null &&
      readWorkspaceDeleteAuthority(found.metadata) === WORKSPACE_DELETE_AUTHORITY.workspaceScan
        ? null
        : found;
    if (
      existing?.deleted_at ||
      (existing !== null && existing.upload_status !== "active") ||
      (input.expectedVersionId === null ? existing !== null : existing?.current_version_id !== input.expectedVersionId)
    )
      throw new CanonicalProjectFileVersionConflictError();
    const version = existing?.current_version_id
      ? await client.query<{ checksum_sha256: string | null; size_bytes: string | number }>(
          `SELECT checksum_sha256, size_bytes FROM project_file_versions WHERE id = $1`,
          [existing.current_version_id],
        )
      : null;
    if (input.sourceReceipt) await validateExportSources(client, input.projectId, input.sourceReceipt, resolvedStorage);
    // On a project VM the Drive is the tree and the Files row its mirror: the
    // version check above is the whole baseline, and the host folder is a stale
    // cache that must neither veto the save nor receive the bytes.
    if (!onDrive) {
      let fd = openSync(dirname(dirname(cwd)), DIRECTORY_OPEN_FLAGS);
      descriptors.push(fd);
      for (const segment of ["projects", input.projectId, ...input.path.split("/").slice(0, -1)]) {
        const child = openDirectoryPathAt(fd, segment);
        descriptors.push(child);
        bindings.push({ parent: fd, name: segment, identity: fstatSync(child) });
        fd = child;
      }
      parentFd = fd;
      const durableSize = Number(version?.rows[0]?.size_bytes ?? 0);
      if (!Number.isSafeInteger(durableSize) || durableSize < 0)
        throw new WorkerError(
          "Saved file size is invalid; workspace bytes were preserved",
          "PROJECT_WORKSPACE_WRITE_DIVERGED",
          409,
        );
      // Shrinking an older larger file may read its exact durable baseline, but
      // never allocates beyond the existing absolute video workspace byte bound.
      const baselineLimit = Math.min(Math.max(maxBytes, durableSize), GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES);
      const before = readFileAtBoundedResult(fd, fileName, baselineLimit);
      if (before.kind === "untrusted" && before.reason === "oversized")
        throw new WorkerError(
          `Existing workspace file exceeds the safe read limit of ${baselineLimit} bytes; reduce it in project chat before saving`,
          "PAYLOAD_TOO_LARGE",
          413,
        );
      if (before.kind === "untrusted")
        throw new WorkerError("Unsafe workspace file was preserved", "PROJECT_WORKSPACE_WRITE_DIVERGED", 409);
      original = before.kind === "data" ? before.data : null;
      assertCanonicalWorkspaceBaseline(original, version?.rows[0]?.checksum_sha256 ?? null);
      for (const binding of bindings) assertDirectoryChildBinding(binding.parent, binding.name, binding.identity);
      candidateWriteStarted = true;
      candidate =
        before.kind === "data"
          ? replaceFileInDirectoryIfBoundWithIdentity(fd, fileName, before.identity, before.data, input.bytes)
          : writeFileExclusiveInDirectoryAt(fd, fileName, input.bytes);
    }
    const result = await writeCanonicalProjectFileInTransaction(
      client,
      {
        ...input,
        expectedVersionId: input.expectedVersionId ?? undefined,
        metadata: {
          ...input.metadata,
          ...(input.sourceReceipt
            ? {
                source_receipt: JSON.stringify({
                  composition_version_id: input.sourceReceipt.composition_version_id,
                  assets: input.sourceReceipt.assets,
                }),
              }
            : {}),
        },
      },
      resolvedStorage,
    );
    if (drive && staged) {
      const temp = staged;
      staged = null;
      if ((await drive.placeStaged(temp, input.path, { replace: true })) !== "renamed")
        throw new Error("Staged Drive bytes disappeared before placement");
    }
    if (candidate && parentFd !== undefined) {
      for (const binding of bindings) assertDirectoryChildBinding(binding.parent, binding.name, binding.identity);
      const after = readFileAtBoundedResult(parentFd, fileName, maxBytes);
      if (
        after.kind !== "data" ||
        after.identity.dev !== candidate.dev ||
        after.identity.ino !== candidate.ino ||
        !after.data.equals(Buffer.from(input.bytes))
      )
        throw new Error("Workspace changed during publication");
    }
    commitStarted = true;
    await client.query("COMMIT");
    committed = true;
    return result;
  } catch (error) {
    if (commitStarted)
      throw new WorkerError(
        "Workspace bytes were written, but the durable save outcome is unknown; reload before retrying",
        "PROJECT_WORKSPACE_WRITE_PARTIAL_COMMIT",
        500,
      );
    if (candidateWriteStarted && !candidate)
      throw new WorkerError(
        "Workspace write outcome is uncertain; reload before retrying",
        "PROJECT_WORKSPACE_WRITE_PARTIAL_COMMIT",
        500,
      );
    if (candidate && parentFd !== undefined) {
      try {
        replaceFileInDirectoryIfBound(parentFd, fileName, candidate, input.bytes, original);
      } catch {
        throw new WorkerError(
          "Workspace publication failed and changed bytes could not safely be restored",
          "PROJECT_WORKSPACE_WRITE_PARTIAL_COMMIT",
          500,
        );
      }
    }
    throw error;
  } finally {
    if (client) {
      if (!committed) await client.query("ROLLBACK").catch(() => undefined);
      client.release(commitStarted && !committed);
    }
    for (const fd of descriptors.reverse()) closeSync(fd);
    if (drive && staged) await drive.lease.remove(staged).catch(() => undefined);
    await lock.lease.release();
  }
}
