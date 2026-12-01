/**
 * The project tree as Files holds it, for readers that used to read the host
 * project folder. A project on its project VM keeps its tree on the Drive; the
 * host folder is empty (new projects) or a frozen phase-1 copy (old ones). Files
 * is the Drive's read mirror and is read without waking the VM, so a preview
 * card, an artifact list or an export reads this instead.
 */

import type { ArtifactDiscoveryTree } from "@/agent/artifact-discovery.ts";
import { isClaimedProjectWorkspace, type WorkspaceFile } from "@/agent/workspace.ts";
import { WORKSPACE_PLATFORM_MANIFEST_MAX_BYTES } from "@/agent/workspace-platform-files.ts";
import type { PgPool } from "@/db/pool.ts";
import { loadCanonicalProjectFilePaths } from "@/project-files/canonical-project-file-path.ts";
import { isProjectFilesWriteOnDrive } from "@/project-files/drive-write-through.ts";
import { findLiveProjectFilesAtPath, type LiveProjectFileAtPath } from "@/project-files/project-file-path.ts";
import type { StorageDriver } from "@/storage/driver.ts";

export interface ProjectTreeFilesSource {
  /** Live files with their project-relative paths, newest first, at most `maxFiles`. */
  list(options?: { maxFiles?: number }): Promise<WorkspaceFile[]>;
  /** One live file's current bytes, or null when absent or over `maxBytes`. */
  read(path: string, maxBytes: number): Promise<Buffer | null>;
}

/** True when a session's tree is its project's Drive, so the host folder must not be read. */
export async function sessionTreeIsOnDrive(projectId: string | null, cwdPath: string): Promise<boolean> {
  return Boolean(
    projectId && isClaimedProjectWorkspace(projectId, cwdPath) && (await isProjectFilesWriteOnDrive(projectId)),
  );
}

const DEFAULT_MAX_FILES = 10_000;

/**
 * `list` resolves rows through the mirror's own resolver (`loadCanonicalProjectFilePaths`);
 * `read` looks one path up with `findLiveProjectFileAtPath`. Either way
 * a path here is the path the Drive holds.
 */
export function createProjectTreeFilesSource(
  pool: Pick<PgPool, "query">,
  storage: Pick<StorageDriver, "head" | "getStream">,
  projectId: string,
): ProjectTreeFilesSource {
  return {
    async list(options = {}) {
      const rows = await pool.query<{
        id: string;
        size_bytes: string | number | null;
        mime_type: string | null;
        updated_at: Date | string | null;
      }>(
        `SELECT pf.id::text, pf.size_bytes, pf.mime_type, pf.updated_at
           FROM project_files pf
          WHERE pf.project_id = $1 AND pf.deleted_at IS NULL AND pf.upload_status = 'active'
            AND pf.current_version_id IS NOT NULL
          ORDER BY pf.updated_at DESC, pf.id DESC
          LIMIT $2`,
        [projectId, options.maxFiles ?? DEFAULT_MAX_FILES],
      );
      const { paths } = await loadCanonicalProjectFilePaths(
        pool,
        projectId,
        rows.rows.map((row) => row.id),
      );
      return rows.rows.flatMap((row) => {
        const path = paths.get(row.id);
        if (!path) return [];
        return [
          {
            path,
            size: Number(row.size_bytes ?? 0),
            mimeType: row.mime_type ?? "application/octet-stream",
            mtimeMs: row.updated_at ? new Date(row.updated_at).getTime() : 0,
          },
        ];
      });
    },
    async read(path, maxBytes) {
      const file = await findLiveProjectFileAtPath(pool, projectId, path);
      // Absent, or two live rows on one path (ambiguous): read neither.
      if (file === "missing" || file === "ambiguous") return null;
      return readStoredBytes(storage, file.storagePath, maxBytes);
    },
  };
}

/** A live Files row with stored bytes. */
export interface LiveProjectFile {
  storagePath: string;
  mimeType: string | null;
}

/**
 * The one live Files row whose resolved path is `path` (folder chain, then
 * `metadata.source_path`, then bare name), or why there is none. Two rows at
 * one path fail closed as "ambiguous". The single path-to-row lookup for every
 * reader of a Drive project's tree from Files.
 */
export async function findLiveProjectFileAtPath(
  pool: Pick<PgPool, "query">,
  projectId: string,
  path: string,
): Promise<LiveProjectFile | "missing" | "ambiguous"> {
  const [row, ...others] = (await findLiveProjectFilesAtPath(pool, projectId, path)).filter(
    (match): match is LiveProjectFileAtPath & { storage_path: string } => match.storage_path !== null,
  );
  if (!row) return "missing";
  if (others.length > 0) return "ambiguous";
  return { storagePath: row.storage_path, mimeType: row.mime_type };
}

/** A stored blob's bytes, or null when it is missing or over `maxBytes`. */
export async function readStoredBytes(
  storage: Pick<StorageDriver, "head" | "getStream">,
  key: string,
  maxBytes: number,
): Promise<Buffer | null> {
  const head = await storage.head(key).catch(() => null);
  if (!head || head.size > maxBytes) return null;
  const reader = (await storage.getStream(key)).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

/** Artifact discovery over Files: manifests are read up to the platform manifest cap. */
export function filesArtifactDiscoveryTree(
  source: ProjectTreeFilesSource,
  options: { maxFiles?: number } = {},
): ArtifactDiscoveryTree {
  return {
    list: () => source.list(options),
    async readText(path) {
      const bytes = await source.read(path, WORKSPACE_PLATFORM_MANIFEST_MAX_BYTES);
      if (!bytes) throw new Error(`project file unreadable: ${path}`);
      return bytes.toString("utf-8");
    },
  };
}
