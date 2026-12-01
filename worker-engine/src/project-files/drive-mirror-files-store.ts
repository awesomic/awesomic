/**
 * The PostgreSQL Files side of the one-way Drive mirror (`queue/turn-workspace-export.ts`).
 * Every write is one transaction admitted as workspace projection, and a
 * compare-and-set on the row's `current_version_id`.
 */

import type { PoolClient } from "pg";
import { mimeFromPath } from "@/agent/mime-detect.ts";
import {
  WORKSPACE_DELETE_AUTHORITY,
  WORKSPACE_DELETE_AUTHORITY_METADATA_KEY,
} from "@/agent/workspace-deletion-contract.ts";
import {
  loadExistingProjectFile,
  WORKSPACE_DURABLE_READ_PROVENANCE,
  WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY,
  writeCanonicalProjectFileInTransaction,
} from "@/agent/workspace-sync.ts";
import { authorizeWorkspaceSyncProjection } from "@/agent/workspace-sync-admission.ts";
import type { PgPool } from "@/db/pool.ts";
import type { FilesMirrorRow, FilesMirrorSeen, FilesMirrorStore } from "@/queue/turn-workspace-export.ts";
import type {
  WorkspaceBaselineLostDigests,
  WorkspaceBaselineLostPathHistory,
} from "@/sandbox/workspace-baseline-lost-recovery.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { foldProjectPath } from "@/workspace-rollout/workspace-project-files-projection.ts";
import { loadCanonicalProjectFilePaths, resolveEachProjectFilePath } from "./canonical-project-file-path.ts";
import { PROJECT_FILE_RECENCY_SQL, pickCanonicalRowPerPath } from "./canonical-row-per-path.ts";
import { filesLeafCaseKeyQuery } from "./files-leaf-case-key.ts";
import { candidateNamesForPath } from "./project-file-path.ts";
import { lockProjectFilePath } from "./project-file-path-lock.ts";

export const DRIVE_MIRROR_SOURCE_KIND = "drive_mirror";
export const MIRROR_STALE_METADATA_KEY = "mirror_stale";
export const MIRROR_SEEN_METADATA_KEY = "mirror_seen";
/** The version the stale mark was recorded against; a newer version (a user's upload) clears the mark. */
export const MIRROR_STALE_VERSION_METADATA_KEY = "mirror_stale_version";
/**
 * The version the Drive bootstrap could not copy (a name too long for the Drive,
 * a missing stored object). The mirror never trashes a row still at that version.
 */
export const MIRROR_NOT_ON_DRIVE_VERSION_METADATA_KEY = "mirror_not_on_drive_version";
/**
 * `{ versionId, uid }`: the Drive file's owner uid when the mirror wrote that
 * version. Tied to the version, so a later Files edit never inherits it.
 */
export const MIRROR_WRITER_METADATA_KEY = "mirror_writer";

type Client = PoolClient;

/**
 * A Files rename or move holds this project key exclusively from its Drive
 * rename to its commit (`renameFilesRowThen`); every mirror transaction holds it
 * shared. A refresh that scanned the renamed Drive therefore writes and trashes
 * against the path the rename committed, never the one Files listed before it.
 */
export async function lockProjectFilePaths(
  client: Pick<PgPool, "query">,
  projectId: string,
  mode: "exclusive" | "shared",
): Promise<void> {
  const lock = mode === "exclusive" ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared";
  await client.query(`SELECT ${lock}(hashtextextended('project-file-paths:' || $1, 0))`, [projectId]);
}

/**
 * The `project_files.kind` members that hold stored bytes, so a Drive file can
 * stand for them. A `link` row (a URL, a Figma link) has no bytes and no Drive
 * copy; the mirror never lists it, so a refresh never trashes it. Named
 * members only: a new kind stays out of the mirror until it is admitted here.
 */
export const DRIVE_MIRRORED_FILE_KINDS = ["file", "generated_artifact", "reference", "video", "design_md"] as const;

/**
 * The metadata of each version the mirror writes. The read provenance lets an
 * agent's or a preview's read fall back to this Files copy (`agent-cwd.ts`):
 * on a Drive turn the worker host holds no copy of the file.
 */
export function driveMirrorFileMetadata(path: string) {
  return {
    source_kind: DRIVE_MIRROR_SOURCE_KIND,
    source_path: path,
    [WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY]: WORKSPACE_DURABLE_READ_PROVENANCE.projectDriveMirror,
  };
}

/**
 * Mark each row's current version as one the Drive bootstrap could not copy.
 * A row whose version moved since is left alone: its new bytes went to the Drive.
 */
export async function recordBootstrapSkippedRows(
  pool: Pick<PgPool, "query">,
  projectId: string,
  rows: ReadonlyArray<{ fileId: string; versionId: string | null }>,
): Promise<void> {
  const marked = rows.filter((row) => row.versionId !== null);
  if (marked.length === 0) return;
  await pool.query(
    `UPDATE project_files pf
        SET metadata = COALESCE(pf.metadata, '{}'::jsonb) || jsonb_build_object($2::text, skipped.version_id::text)
       FROM unnest($3::uuid[], $4::uuid[]) AS skipped(file_id, version_id)
      WHERE pf.id = skipped.file_id AND pf.project_id = $1 AND pf.deleted_at IS NULL
        AND pf.current_version_id = skipped.version_id`,
    [
      projectId,
      MIRROR_NOT_ON_DRIVE_VERSION_METADATA_KEY,
      marked.map((row) => row.fileId),
      marked.map((row) => row.versionId),
    ],
  );
}

/** The live rows still owed to the Drive: their current version carries the not-on-Drive mark. */
export async function listOwedDriveRows(
  pool: Pick<PgPool, "query">,
  projectId: string,
): Promise<Array<{ fileId: string; versionId: string; path: string; sizeBytes: number; checksum: string | null }>> {
  const rows = await pool.query<{
    id: string;
    current_version_id: string;
    size_bytes: string | number | null;
    checksum_sha256: string | null;
  }>(
    `SELECT pf.id::text, pf.current_version_id::text, pf.size_bytes, pfv.checksum_sha256
       FROM project_files pf
       LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
      WHERE pf.project_id = $1 AND pf.deleted_at IS NULL AND pf.upload_status = 'active'
        AND pf.metadata ->> $2 = pf.current_version_id::text`,
    [projectId, MIRROR_NOT_ON_DRIVE_VERSION_METADATA_KEY],
  );
  if (rows.rows.length === 0) return [];
  const { paths } = await loadCanonicalProjectFilePaths(
    pool,
    projectId,
    rows.rows.map((row) => row.id),
  );
  return rows.rows.flatMap((row) => {
    const path = paths.get(row.id);
    if (!path) return [];
    const sizeBytes = Number(row.size_bytes ?? 0);
    return [{ fileId: row.id, versionId: row.current_version_id, path, sizeBytes, checksum: row.checksum_sha256 }];
  });
}

/** Drop the not-on-Drive mark of rows that reached the Drive; a mark for another version is left alone. */
export async function clearOwedDriveRows(
  pool: Pick<PgPool, "query">,
  projectId: string,
  rows: ReadonlyArray<{ fileId: string; versionId: string | null }>,
): Promise<void> {
  const marked = rows.filter((row) => row.versionId !== null);
  if (marked.length === 0) return;
  await pool.query(
    `UPDATE project_files pf SET metadata = pf.metadata - $2::text
       FROM unnest($3::uuid[], $4::text[]) AS landed(file_id, version_id)
      WHERE pf.id = landed.file_id AND pf.project_id = $1 AND pf.metadata ->> $2 = landed.version_id`,
    [
      projectId,
      MIRROR_NOT_ON_DRIVE_VERSION_METADATA_KEY,
      marked.map((row) => row.fileId),
      marked.map((row) => row.versionId),
    ],
  );
}

function readMetadata(value: unknown): Record<string, unknown> {
  const parsed = typeof value === "string" ? safeParse(value) : value;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** The recorded owner uid of `versionId`'s mirrored bytes, or undefined. */
function readMirroredFromUid(value: unknown, versionId: string | null): number | undefined {
  const writer = readMetadata(value);
  return versionId !== null && writer.versionId === versionId && Number.isInteger(writer.uid)
    ? (writer.uid as number)
    : undefined;
}

/** The bootstrap could not copy this version to the Drive (`recordBootstrapSkippedRows`); it is still owed there. */
function isOwedToDrive(metadata: Record<string, unknown>, versionId: string | null): boolean {
  return versionId !== null && metadata[MIRROR_NOT_ON_DRIVE_VERSION_METADATA_KEY] === versionId;
}

function readSeen(value: unknown): FilesMirrorSeen | null {
  const seen = readMetadata(value);
  const versionId = seen.versionId;
  if (typeof seen.size !== "number" || typeof seen.mtimeMs !== "number") return null;
  if (versionId !== null && typeof versionId !== "string") return null;
  return { versionId, size: seen.size, mtimeMs: seen.mtimeMs };
}

const underScope = (path: string, roots: readonly string[]) =>
  roots.some((root) => {
    const [p, r] = [path.toLowerCase(), root.toLowerCase()];
    return p === r || p.startsWith(`${r}/`);
  });

/**
 * Ids of the live files that can sit under one of the lowercased roots `$2`,
 * found by walking DOWN from the project root along each root's folder names
 * only. The cost is the folders on each root's chain, the files directly in
 * them, and the root's own subtree, never the whole project: a refresh after
 * one Files save resolves a handful of rows, not thousands. A name may carry
 * a sub-path (`images/img-1.png`), so a file in a chain folder matches when
 * its folder path plus name is the root or under it. The caller's exact
 * `underScope` check on the resolved path stays the final filter.
 */
const FILES_UNDER_ROOTS_SQL = `
  WITH RECURSIVE roots AS (
    SELECT DISTINCT root FROM unnest($2::text[]) AS root
  ), walk AS (
    SELECT folder.id, lower(folder.name) AS path, roots.root, ARRAY[folder.id] AS ancestry
      FROM project_folders folder
      JOIN roots ON roots.root = lower(folder.name) OR starts_with(roots.root, lower(folder.name) || '/')
     WHERE folder.project_id = $1 AND folder.parent_folder_id IS NULL AND folder.deleted_at IS NULL
    UNION ALL
    SELECT child.id, walk.path || '/' || lower(child.name), walk.root, walk.ancestry || child.id
      FROM walk
      JOIN project_folders child ON child.parent_folder_id = walk.id
     WHERE child.project_id = $1 AND child.deleted_at IS NULL
       AND NOT child.id = ANY(walk.ancestry)
       AND (walk.path = walk.root OR starts_with(walk.path, walk.root || '/')
            OR walk.root = walk.path || '/' || lower(child.name)
            OR starts_with(walk.root, walk.path || '/' || lower(child.name) || '/'))
  )
  SELECT file.id FROM project_files file JOIN walk ON file.parent_folder_id = walk.id
   WHERE file.project_id = $1 AND file.deleted_at IS NULL
     AND (walk.path || '/' || lower(file.name) = walk.root
          OR starts_with(walk.path || '/' || lower(file.name), walk.root || '/'))
  UNION
  SELECT file.id FROM project_files file JOIN roots ON lower(file.name) = roots.root
                                                    OR starts_with(lower(file.name), roots.root || '/')
   WHERE file.project_id = $1 AND file.parent_folder_id IS NULL AND file.deleted_at IS NULL`;

/**
 * One transaction admitted as the canonical workspace projection. Every Files
 * row write of the Drive mirror goes through it: a project whose rollout is
 * `enabled` fences any project_files write without that marker.
 */
export async function inDriveMirrorProjection<T>(pool: PgPool, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await authorizeWorkspaceSyncProjection(client);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export function createDriveMirrorFilesStore(pool: PgPool, storage: StorageDriver): FilesMirrorStore {
  const inProjection = <T>(projectId: string, fn: (client: Client) => Promise<T>) =>
    inDriveMirrorProjection(pool, async (client) => {
      await lockProjectFilePaths(client, projectId, "shared");
      return fn(client);
    });

  return {
    async listLiveRows(projectId, scope) {
      const rows = await pool.query<{
        id: string;
        name: string;
        parent_folder_id: string | null;
        current_version_id: string | null;
        size_bytes: string | number | null;
        checksum_sha256: string | null;
        metadata: unknown;
      }>(
        `SELECT pf.id::text, pf.name, pf.parent_folder_id::text, pf.current_version_id::text, pf.size_bytes,
                pfv.checksum_sha256, pf.metadata
           FROM project_files pf
           LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
          WHERE pf.project_id = $1 AND pf.deleted_at IS NULL AND pf.upload_status = 'active'
            -- Only rows with stored bytes: a row with no version (a link, a legacy row) has no Drive copy to miss.
            AND pf.current_version_id IS NOT NULL AND pf.kind = ANY($${scope.kind === "paths" ? 3 : 2}::text[])
            ${scope.kind === "paths" ? `AND pf.id IN (${FILES_UNDER_ROOTS_SQL})` : ""}
          ORDER BY ${PROJECT_FILE_RECENCY_SQL}`,
        scope.kind === "paths"
          ? [projectId, scope.paths.map((path) => path.toLowerCase()), [...DRIVE_MIRRORED_FILE_KINDS]]
          : [projectId, [...DRIVE_MIRRORED_FILE_KINDS]],
      );
      const { paths } = await loadCanonicalProjectFilePaths(
        pool,
        projectId,
        rows.rows.map((row) => row.id),
      );
      const result: FilesMirrorRow[] = [];
      // One row per path, the one the canonical writer updates: the bootstrap
      // copies each row to the Drive and the refresh writes Drive bytes back to
      // it by path, so a twin listed too could put stale bytes on the Drive or
      // compare-and-set against a row the writer never touches (issue #2179).
      for (const [path, { row, shadows }] of pickCanonicalRowPerPath(rows.rows, (row) => paths.get(row.id))) {
        if (scope.kind === "paths" && !underScope(path, scope.paths)) continue;
        const metadata = readMetadata(row.metadata);
        const mirroredFromUid = readMirroredFromUid(metadata[MIRROR_WRITER_METADATA_KEY], row.current_version_id);
        result.push({
          fileId: row.id,
          path,
          versionId: row.current_version_id,
          sizeBytes: Number(row.size_bytes ?? 0),
          checksum: row.checksum_sha256,
          seen: readSeen(metadata[MIRROR_SEEN_METADATA_KEY]),
          stale:
            metadata[MIRROR_STALE_METADATA_KEY] === true &&
            metadata[MIRROR_STALE_VERSION_METADATA_KEY] === row.current_version_id,
          notOnDrive: isOwedToDrive(metadata, row.current_version_id),
          ...(mirroredFromUid === undefined ? {} : { mirroredFromUid }),
          ...(shadows.length === 0
            ? {}
            : {
                shadows: shadows.map((shadow) => ({
                  fileId: shadow.id,
                  versionId: shadow.current_version_id,
                  sizeBytes: Number(shadow.size_bytes ?? 0),
                  checksum: shadow.checksum_sha256,
                  // A shadow's save may be the one still owed to the Drive; the refresh must see it too.
                  notOnDrive: isOwedToDrive(readMetadata(shadow.metadata), shadow.current_version_id),
                })),
              }),
        });
      }
      return result;
    },

    async listVersionChecksums(projectId, fileIds) {
      const result = new Map<string, string[]>();
      if (fileIds.length === 0) return result;
      const rows = await pool.query<{ file_id: string; checksum_sha256: string }>(
        `SELECT pfv.file_id::text, pfv.checksum_sha256
           FROM project_file_versions pfv
           JOIN project_files pf ON pf.id = pfv.file_id
          WHERE pf.project_id = $1 AND pfv.file_id = ANY($2::uuid[]) AND pfv.checksum_sha256 IS NOT NULL`,
        [projectId, [...fileIds]],
      );
      for (const row of rows.rows) result.set(row.file_id, [...(result.get(row.file_id) ?? []), row.checksum_sha256]);
      return result;
    },

    async writeVersion({ projectId, path, bytes, expectedVersionId, ownerUid }) {
      return inProjection(projectId, async (client) => {
        const team = await client.query<{ team_id: string }>(`SELECT team_id FROM projects WHERE id = $1`, [projectId]);
        const teamId = team.rows[0]?.team_id;
        if (!teamId) throw new Error("Project not found for the Files mirror");
        // The same per-path key the canonical writer takes, so the check and the write are one step.
        await lockProjectFilePath(client, projectId, path);
        const existing = await loadExistingProjectFile(client, projectId, path);
        const live = existing && !existing.deleted_at ? existing : null;
        if ((live?.current_version_id ?? null) !== expectedVersionId) return "conflict";
        if (existing?.deleted_at) {
          // The Drive is the truth: a path it has comes back on the same row, whoever trashed it.
          await client.query(`UPDATE project_files SET deleted_at = NULL, metadata = metadata - $2 WHERE id = $1`, [
            existing.id,
            WORKSPACE_DELETE_AUTHORITY_METADATA_KEY,
          ]);
        }
        const written = await writeCanonicalProjectFileInTransaction(
          client,
          {
            teamId,
            projectId,
            path,
            bytes,
            mimeType: mimeFromPath(path),
            ...(existing?.current_version_id ? { expectedVersionId: existing.current_version_id } : {}),
            metadata: driveMirrorFileMetadata(path),
            allowEmpty: true,
          },
          storage,
        );
        // Only a new version is these bytes' own; a deduplicated save keeps whoever wrote it first.
        if (ownerUid !== undefined && written.versionId !== existing?.current_version_id) {
          await client.query(
            `UPDATE project_files SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object($2::text, $3::jsonb)
              WHERE id = $1`,
            [
              written.fileId,
              MIRROR_WRITER_METADATA_KEY,
              JSON.stringify({ versionId: written.versionId, uid: ownerUid }),
            ],
          );
        }
        return written.versionId === existing?.current_version_id && !existing.deleted_at ? "unchanged" : "written";
      });
    },

    async trash({ projectId, fileId, path, expectedVersionId }) {
      return inProjection(projectId, async (client) => {
        const locked = await client.query(
          `SELECT 1 FROM project_files
            WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL
              AND current_version_id IS NOT DISTINCT FROM $3::uuid
            FOR UPDATE`,
          [fileId, projectId, expectedVersionId],
        );
        if (locked.rows.length === 0) return "conflict";
        // A Files rename or folder move keeps the version: the scan proved only the listed path absent.
        const { paths } = await loadCanonicalProjectFilePaths(client, projectId, [fileId]);
        if (paths.get(fileId) !== path) return "conflict";
        await client.query(
          `UPDATE project_files SET deleted_at = NOW(), metadata = metadata || jsonb_build_object($2::text, $3::text)
            WHERE id = $1`,
          [fileId, WORKSPACE_DELETE_AUTHORITY_METADATA_KEY, WORKSPACE_DELETE_AUTHORITY.workspaceScan],
        );
        return "trashed";
      });
    },

    async renameRow({ projectId, fileId, expectedVersionId, path }) {
      return inProjection(projectId, async (client) => {
        const locked = await client.query<{ name: string; parent_folder_id: string | null }>(
          `SELECT name, parent_folder_id::text FROM project_files
            WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL
              AND current_version_id IS NOT DISTINCT FROM $3::uuid
            FOR UPDATE`,
          [fileId, projectId, expectedVersionId],
        );
        const row = locked.rows[0];
        if (!row) return "conflict";
        // A name may carry a sub-path (`images/img-1.png`); it covers that many trailing segments.
        const segments = path.split("/");
        const nameDepth = row.name.split("/").length;
        const name = segments.slice(-nameDepth).join("/");
        if (name.toLowerCase() !== row.name.toLowerCase()) return "conflict";
        await client.query(
          `UPDATE project_files
              SET name = $2,
                  metadata = CASE WHEN metadata ? 'source_path'
                                  THEN jsonb_set(metadata, '{source_path}', to_jsonb($3::text))
                                  ELSE metadata END
            WHERE id = $1`,
          [fileId, name, path],
        );
        // Each folder above takes the Drive's case too (`Docs/` -> `docs/`).
        let folderId = row.parent_folder_id;
        for (let index = segments.length - nameDepth - 1; folderId && index >= 0; index--) {
          const folder = await client.query<{ parent_folder_id: string | null }>(
            `UPDATE project_folders SET name = $3
              WHERE id = $1 AND project_id = $2 AND lower(name) = lower($3)
            RETURNING parent_folder_id::text`,
            [folderId, projectId, segments[index]],
          );
          folderId = folder.rows[0]?.parent_folder_id ?? null;
        }
        return "renamed";
      });
    },

    async renameToFreeName({ projectId, fileId, expectedVersionId, path, to }) {
      return inProjection(projectId, async (client) => {
        const locked = await client.query<{ name: string; parent_folder_id: string | null }>(
          `SELECT name, parent_folder_id::text FROM project_files
            WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL
              AND current_version_id IS NOT DISTINCT FROM $3::uuid
            FOR UPDATE`,
          [fileId, projectId, expectedVersionId],
        );
        const row = locked.rows[0];
        const { paths } = await loadCanonicalProjectFilePaths(client, projectId, [fileId]);
        if (!row || paths.get(fileId) !== path || !path.endsWith(row.name)) return "conflict";
        const folder = path.slice(0, path.length - row.name.length);
        const name = to.slice(folder.length);
        if (!to.startsWith(folder) || name.split("/").length !== row.name.split("/").length) return "conflict";
        const taken = await client.query(
          `SELECT 1 FROM project_files
            WHERE project_id = $1 AND parent_folder_id IS NOT DISTINCT FROM $2::uuid AND deleted_at IS NULL
              AND lower(name) = lower($3)`,
          [projectId, row.parent_folder_id, name],
        );
        if (taken.rows.length > 0) return "taken";
        // Any other spelling of the target path counts too: a flat row named
        // `out/index (1).html` and a folder-form `index (1).html` in `out` are
        // one path, so a free name in this row's own form may still be taken.
        const sameNames = await client.query<{ id: string }>(
          `SELECT id::text FROM project_files
            WHERE project_id = $1 AND deleted_at IS NULL
              AND lower(name) = ANY(ARRAY(SELECT lower(wanted) FROM unnest($2::text[]) AS wanted))`,
          [projectId, candidateNamesForPath(to)],
        );
        const samePaths = await resolveEachProjectFilePath(
          client,
          projectId,
          sameNames.rows.map((other) => other.id),
        );
        if ([...samePaths.values()].some((other) => foldProjectPath(other) === foldProjectPath(to))) return "taken";
        await client.query(
          `UPDATE project_files
              SET name = $2,
                  metadata = CASE WHEN metadata ? 'source_path'
                                  THEN jsonb_set(metadata, '{source_path}', to_jsonb($3::text))
                                  ELSE metadata END
            WHERE id = $1`,
          [fileId, name, to],
        );
        return "renamed";
      });
    },

    async recordOverCap({ projectId, fileId, expectedVersionId, seen, stale }) {
      return inProjection(projectId, async (client) => {
        const patch = {
          [MIRROR_STALE_METADATA_KEY]: stale,
          [MIRROR_STALE_VERSION_METADATA_KEY]: stale ? expectedVersionId : null,
          ...(seen ? { [MIRROR_SEEN_METADATA_KEY]: seen } : {}),
        };
        const recorded = await client.query(
          `UPDATE project_files
              SET metadata = (COALESCE(metadata, '{}'::jsonb) - $4::text) || $5::jsonb
            WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL
              AND current_version_id IS NOT DISTINCT FROM $3::uuid
          RETURNING id`,
          [fileId, projectId, expectedVersionId, MIRROR_SEEN_METADATA_KEY, JSON.stringify(patch)],
        );
        return recorded.rows.length > 0 ? "recorded" : "conflict";
      });
    },
  };
}

/**
 * The Files history a baseline-less crash recovery judges each pulled path by,
 * keyed by `foldProjectPath`. Path-bound on purpose: bytes another file once
 * had prove nothing about this one. Only `paths` are looked up, and each file
 * resolves on its own (the flag-independent resolver: a recovered turn's
 * shared tree outlives a flag change), so a live file elsewhere in the project
 * whose path does not resolve (a broken folder chain, an unsafe name, deleted
 * meanwhile) cannot fail the lookup. A path is left out, and recovery keeps
 * the host copy, when no single live file has it, or a version the push could
 * have sent has no recorded digest.
 *
 * "Could have sent" starts at the turn's start: its first checkout
 * (`sandbox_turn_admissions.created_at`, written before the push), else its
 * own message (`agent_messages.created_at`, earlier still). Both precede the
 * push, so the version current then plus every later one covers whatever the
 * push copied, while an older version the agent restored on purpose is not
 * mistaken for a stale copy. A turn with neither row has no start, so no path
 * gets a history.
 */
export async function listRecoveryPathHistories(
  pool: Pick<PgPool, "query">,
  input: { projectId: string; sessionId: string; turnId: string; paths: readonly string[] },
): Promise<WorkspaceBaselineLostDigests> {
  const wanted = new Set(input.paths.map(foldProjectPath));
  if (wanted.size === 0) return new Map();
  const leafName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
  const wantedNames = new Set([...wanted].map(leafName));
  // Narrow by file name in the query, so recovery reads only files whose name
  // can match a requested leaf, never the project's whole inventory, and walks
  // only their folder chains. The case key is a locale-independent superset of
  // the fold; the exact `foldProjectPath` match below decides.
  const caseKeys = filesLeafCaseKeyQuery(wantedNames);
  const live = await pool.query<{ id: string; name: string }>(
    `SELECT id::text, name FROM project_files
      WHERE project_id = $1 AND deleted_at IS NULL AND upload_status = 'active'
        AND translate(normalize(regexp_replace(name, '^.*/', ''), NFC), $3, $4) = ANY($2::text[])`,
    [input.projectId, caseKeys.keys, caseKeys.from, caseKeys.to],
  );
  const candidateIds = live.rows
    .filter((row) => wantedNames.has(leafName(foldProjectPath(row.name))))
    .map((row) => row.id);
  const fileIdsByPath = new Map<string, string[]>();
  for (const [fileId, path] of await resolveEachProjectFilePath(pool, input.projectId, candidateIds)) {
    const folded = foldProjectPath(path);
    if (wanted.has(folded)) fileIdsByPath.set(folded, [...(fileIdsByPath.get(folded) ?? []), fileId]);
  }
  // Two live files folding to one path cannot say which one the host copy is.
  const fileIdByPath = new Map(
    [...fileIdsByPath].flatMap(([path, ids]) => (ids.length === 1 ? [[path, ids[0] as string] as const] : [])),
  );
  if (fileIdByPath.size === 0) return new Map();
  const versions = await pool.query<{
    file_id: string;
    version_number: number | string;
    digest: string | null;
    after_start: boolean;
  }>(
    `WITH turn_start AS (
       SELECT COALESCE(
                (SELECT created_at FROM sandbox_turn_admissions WHERE session_id = $2::uuid AND turn_id = $3::uuid),
                (SELECT created_at FROM agent_messages WHERE id = $3::uuid AND session_id = $2::uuid)
              ) AS at
     )
     SELECT pfv.file_id::text, pfv.version_number, lower(pfv.checksum_sha256) AS digest,
            pfv.created_at > turn_start.at AS after_start
       FROM project_file_versions pfv
      CROSS JOIN turn_start
      WHERE pfv.file_id = ANY($1::uuid[]) AND turn_start.at IS NOT NULL`,
    [[...fileIdByPath.values()], input.sessionId, input.turnId],
  );
  // Group once: filtering every row per path is paths x versions, and a pull carries up to 100,000 files.
  const versionsByFileId = new Map<string, (typeof versions.rows)[number][]>();
  for (const row of versions.rows) {
    const own = versionsByFileId.get(row.file_id);
    if (own) own.push(row);
    else versionsByFileId.set(row.file_id, [row]);
  }
  const histories = new Map<string, WorkspaceBaselineLostPathHistory>();
  for (const [path, fileId] of fileIdByPath) {
    const own = versionsByFileId.get(fileId) ?? [];
    const before = own.filter((row) => !row.after_start);
    const currentAtStart = before.reduce<(typeof own)[number] | undefined>(
      (latest, row) => (!latest || Number(row.version_number) > Number(latest.version_number) ? row : latest),
      undefined,
    );
    const pushable = own.filter((row) => row.after_start || row === currentAtStart);
    if (pushable.length === 0 || pushable.some((row) => row.digest === null)) continue;
    histories.set(path, {
      pushable: new Set(pushable.map((row) => row.digest as string)),
      restorable: new Set(own.flatMap((row) => (row.digest ? [row.digest] : []))),
    });
  }
  return histories;
}

/**
 * SHA-256 digests of the row's versions saved strictly before `versionId`.
 * A Drive file holding one of them is the row's own earlier save, which the
 * owed (later) version replaces; a newer save already on the Drive is never
 * among them, so it is never overwritten by an older owed copy.
 */
export async function listOlderVersionDigests(
  pool: Pick<PgPool, "query">,
  fileId: string,
  versionId: string | null,
): Promise<ReadonlySet<string>> {
  if (versionId === null) return new Set();
  const versions = (
    await pool.query<{ id: string; version_number: number | string; digest: string | null }>(
      `SELECT id::text, version_number, lower(checksum_sha256) AS digest
         FROM project_file_versions WHERE file_id = $1`,
      [fileId],
    )
  ).rows;
  const owed = versions.find((version) => version.id === versionId);
  if (!owed) return new Set();
  const owedNumber = Number(owed.version_number);
  return new Set(
    versions.flatMap((version) =>
      Number(version.version_number) < owedNumber && version.digest ? [version.digest] : [],
    ),
  );
}
