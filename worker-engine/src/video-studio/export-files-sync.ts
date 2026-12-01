/**
 * Mirror a completed Video Studio export into the project **Files** tab so users
 * and agents can find the finished MP4 next to the project's other artifacts.
 *
 * This is a best-effort side effect of a successful export: the export itself
 * already persisted the video (video_assets + video_projects.final_export_asset_id)
 * before this runs, so every failure path here MUST be non-fatal (fail-open,
 * AGENTS.md § Conditional gotchas) — a broken Files mirror can never fail the export turn.
 */

import { randomUUID } from "node:crypto";
import { chooseAvailableFileName } from "@/api/routes/files-helpers.ts";
import { recordBootstrapSkippedRows } from "@/project-files/drive-mirror-files-store.ts";
import { openBackgroundFilesWrite, resolveFilesRowDrivePath } from "@/project-files/drive-write-through.ts";
import type { ProjectFilePathRow } from "@/project-files/project-file-path.ts";
import type { PgPool } from "../db/pool.ts";
import { createLogger } from "../shared/logger.ts";
import type { StorageDriver } from "../storage/driver.ts";
import { buildFileKey } from "../storage/index.ts";

const log = createLogger("video-export-files-sync");

/** `project_files.kind` used for a mirrored Video Studio export. */
export const VIDEO_EXPORT_PROJECT_FILE_KIND = "video" as const;
/** `metadata.source_kind` marker so the mirror row is traceable to its origin. */
export const VIDEO_EXPORT_FILE_SOURCE_KIND = "video_studio_export" as const;

export interface VideoExportFilesSyncDeps {
  pool: PgPool;
  driver: StorageDriver;
}

export interface VideoExportFilesSyncInput {
  videoProjectId: string;
  bytes: ArrayBuffer;
  sizeBytes: number;
  mimeType: string;
}

export interface VideoExportFilesSyncResult {
  registered: boolean;
  reason?: string;
  fileId?: string;
  projectId?: string;
}

interface LinkedProject {
  projectId: string;
  teamId: string;
  title: string;
}

/** Filesystem-safe stem from a video project title; never empty. */
export function sanitizeVideoExportFileStem(title: string): string {
  const cleaned = title.replace(/[\\/]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : "Video export";
}

/**
 * Resolve the Files-tab project a Video Studio project belongs to, if any. A
 * video project reaches a project only through its bound agent task, and
 * `tasks.project_id` is nullable forever (056-projects-files.sql §2.3) — the
 * inner join to `projects` yields a row only when a real project is linked, so a
 * standalone video project simply returns null (nothing to mirror into).
 */
async function resolveLinkedProject(pool: PgPool, videoProjectId: string): Promise<LinkedProject | null> {
  const res = await pool.query<{ project_id: string; team_id: string; title: string }>(
    `SELECT t.project_id AS project_id, p.team_id AS team_id, vp.title AS title
       FROM video_projects vp
       JOIN video_project_agent_tasks vpat ON vpat.video_project_id = vp.id
       JOIN tasks t ON t.id = vpat.task_id
       JOIN projects p ON p.id = t.project_id
      WHERE vp.id = $1
      LIMIT 1`,
    [videoProjectId],
  );
  const row = res.rows[0];
  return row ? { projectId: row.project_id, teamId: row.team_id, title: row.title } : null;
}

/**
 * Register/refresh the exported MP4 as a `project_files` row. Idempotent per
 * video project via `project_files.upload_idempotency_key = videoProjectId`: a
 * re-export appends a new file version and updates the same entry instead of
 * piling up duplicates in the Files tab.
 */
export async function syncVideoExportToProjectFiles(
  deps: VideoExportFilesSyncDeps,
  input: VideoExportFilesSyncInput,
): Promise<VideoExportFilesSyncResult> {
  const linked = await resolveLinkedProject(deps.pool, input.videoProjectId);
  if (!linked) return { registered: false, reason: "no linked Files project" };

  const name = `${sanitizeVideoExportFileStem(linked.title)}.mp4`;
  try {
    // Resolve the target file id + next version and upload the bytes BEFORE
    // opening a transaction. The storage upload is a network call, and holding
    // a pooled DB connection open across it (inside BEGIN…COMMIT) would starve
    // the pool — the rest of the repo's file writers (api/routes/files.ts,
    // video-generation-worker's uploadAssetBytes) upload outside any txn for
    // this reason. The unique indexes on project_files.upload_idempotency_key
    // and project_file_versions(file_id, version_number) make the read→write
    // window safe: a concurrent re-export loses the INSERT race and fails open.
    const existing = await deps.pool.query<ProjectFilePathRow>(
      `SELECT id, name, parent_folder_id, metadata FROM project_files
        WHERE project_id = $1 AND upload_idempotency_key = $2 AND deleted_at IS NULL
        LIMIT 1`,
      [linked.projectId, input.videoProjectId],
    );
    const existingRow = existing.rows[0] ?? null;
    const existingId = existingRow?.id ?? null;
    const fileId = existingId ?? randomUUID();

    const versionRes = await deps.pool.query<{ next: number }>(
      `SELECT COALESCE(MAX(version_number), 0) + 1 AS next FROM project_file_versions WHERE file_id = $1`,
      [fileId],
    );
    const versionNumber = Number(versionRes.rows[0]?.next ?? 1);

    const key = buildFileKey({
      teamId: linked.teamId,
      projectId: linked.projectId,
      fileId,
      versionNumber,
      originalName: name,
    });
    const stream = new Response(Buffer.from(input.bytes)).body;
    if (!stream) throw new Error("empty export body");
    const { etag } = await deps.driver.put(key, stream, {
      contentType: input.mimeType,
      sizeBytes: input.sizeBytes,
    });

    // A finished export never wakes a sleeping VM: an unreachable Drive leaves it owed.
    await using filesWrite = await openBackgroundFilesWrite(linked.projectId);

    const drive = filesWrite.drive;
    const stored = { fileId, storageKey: key, sizeBytes: input.sizeBytes };
    let owed = filesWrite.owed;
    let fileName = name;
    const taken = async () =>
      (
        await deps.pool.query<{ name: string }>(
          `SELECT name FROM project_files WHERE project_id = $1 AND parent_folder_id IS NULL AND deleted_at IS NULL`,
          [linked.projectId],
        )
      ).rows.map((row) => row.name);
    try {
      if (existingRow) {
        // A re-export replaces its own file, wherever the user moved or renamed it.
        const path = await resolveFilesRowDrivePath(deps.pool, linked.projectId, existingRow);
        await drive?.apply([{ kind: "write_stored", path, ...stored }]);
      } else {
        // A first export never replaces a same-named file: it takes the first free name.
        const names = await taken();
        fileName = drive
          ? await drive.writeStoredUnderFreeName(stored, { folder: null, name, taken: names })
          : chooseAvailableFileName(name, names);
      }
    } catch (error) {
      if (!drive) throw error;
      // The VM answered but the Drive write failed: the export still lands in Files,
      // owed to the Drive, and the background copy puts it there.
      log.warn("video export did not reach the Drive; it stays owed", {
        project_id: linked.projectId,
        error: String(error).slice(0, 300),
      });
      owed = true;
      if (!existingRow) fileName = chooseAvailableFileName(name, await taken());
    }
    // Metadata-only transaction: fast, local writes with no network call held open.
    const client = await deps.pool.connect();
    try {
      await client.query("BEGIN");
      if (existingId) {
        // The user's own name and place for the file stay.
        await client.query(
          `UPDATE project_files
              SET mime_type = $2, size_bytes = $3, storage_path = $4, upload_status = 'active'
            WHERE id = $1`,
          [fileId, input.mimeType, input.sizeBytes, key],
        );
      } else {
        await client.query(
          `INSERT INTO project_files (
             id, project_id, kind, name, mime_type, size_bytes, storage_path,
             metadata, upload_status, upload_idempotency_key
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'active', $9)`,
          [
            fileId,
            linked.projectId,
            VIDEO_EXPORT_PROJECT_FILE_KIND,
            fileName,
            input.mimeType,
            input.sizeBytes,
            key,
            JSON.stringify({ source_kind: VIDEO_EXPORT_FILE_SOURCE_KIND, video_project_id: input.videoProjectId }),
            input.videoProjectId,
          ],
        );
      }

      const versionId = randomUUID();
      await client.query(
        `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, checksum_sha256)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [versionId, fileId, versionNumber, key, input.sizeBytes, etag ?? null],
      );
      await client.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [fileId, versionId]);
      if (owed) await recordBootstrapSkippedRows(client, linked.projectId, [{ fileId, versionId }]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    return { registered: true, fileId, projectId: linked.projectId };
  } catch (err) {
    log.warn("video export files sync failed", { videoProjectId: input.videoProjectId, error: String(err) });
    return { registered: false, reason: "files sync error" };
  }
}
