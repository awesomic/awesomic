/**
 * Server-side DESIGN.md writer — used by the crawl worker after it
 * enriches the draft DESIGN.md the API handler wrote on POST. Distinct
 * from the HTTP route handler in design-md.ts because the worker has
 * no Request/Response context and no If-Match header to gate on.
 *
 * Optimistic by design: the user could have hand-edited DESIGN.md in
 * the seconds between the import POST and the crawl completing, in
 * which case we still overwrite. That's the documented contract of the
 * import flow — the alternative (skip rewrite if user touched it) is a
 * worse UX because they'd see two snippets of brand info from
 * different sources sitting in the same file.
 */

import { randomUUID } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import { invalidateProjectContext } from "@/project-context/project-context-helpers.ts";
import { lockProjectFilePaths, recordBootstrapSkippedRows } from "@/project-files/drive-mirror-files-store.ts";
import { openBackgroundFilesWrite, resolveFilesRowDrivePath } from "@/project-files/drive-write-through.ts";
import type { ProjectFilePathRow } from "@/project-files/project-file-path.ts";
import { createLogger } from "@/shared/logger.ts";
import { buildFileKey, getStorageDriver } from "@/storage/index.ts";

const log = createLogger("design-md-write");

export async function writeProjectDesignMdFromCrawl(
  pool: PgPool,
  projectId: string,
  content: string,
  uploadedBy: string | null,
): Promise<{ fileId: string; versionId: string; versionNumber: number }> {
  const driver = getStorageDriver();
  const bytes = new TextEncoder().encode(content);
  // Opened before the transaction: its bootstrap or wake refresh must never wait
  // on this transaction's row lock; the per-path refresh runs after it ends.
  // A sleeping VM is never woken for it, nor does an unreachable Drive fail it: it is then owed.
  await using filesWrite = await openBackgroundFilesWrite(projectId);
  const drive = filesWrite.drive;
  let owed = filesWrite.owed;
  const projectRow = await pool.query<{ team_id: string }>(`SELECT team_id FROM projects WHERE id = $1`, [projectId]);
  const teamId = projectRow.rows[0]?.team_id;
  if (!teamId) throw new Error(`project not found: ${projectId}`);
  const unreachable = (error: unknown) => {
    log.warn("DESIGN.md could not reach the Drive; it stays owed", { project_id: projectId, error: String(error) });
    owed = true;
    return null;
  };
  // The bytes move into a hidden Drive temp before the row lock below, so a slow
  // Drive holds no lock a chat's save of DESIGN.md waits on; only the rename that
  // makes them visible runs under it. DESIGN.md sits at the project root, so its temp does too.
  let staged = drive
    ? await drive.stageBytes({ path: "DESIGN.md", bytes, teamId, storage: driver }).catch(unreachable)
    : null;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // A Files rename of DESIGN.md in flight holds this until Files has its new name.
    if (drive) await lockProjectFilePaths(client, projectId, "shared");

    const existing = await client.query<ProjectFilePathRow>(
      `SELECT id, name, parent_folder_id, metadata FROM project_files
        WHERE project_id = $1 AND kind = 'design_md' AND parent_folder_id IS NULL AND deleted_at IS NULL
        FOR UPDATE`,
      [projectId],
    );
    // A renamed DESIGN.md is written in place on the Drive, never beside it under the default name.
    const path = existing.rows[0] ? await resolveFilesRowDrivePath(client, projectId, existing.rows[0]) : "DESIGN.md";
    if (drive && staged) {
      const temp = staged;
      staged = null;
      const placed = await drive.placeStaged(temp, path, { replace: true }).catch(unreachable);
      if (placed !== null && placed !== "renamed")
        unreachable(new Error("Staged Drive bytes disappeared before placement"));
    }
    const fileId = existing.rows[0]?.id ?? randomUUID();
    const isNew = !existing.rows[0];

    const vNext = await client.query<{ v: number }>(
      `SELECT COALESCE(MAX(version_number), 0) + 1 AS v FROM project_file_versions WHERE file_id = $1`,
      [fileId],
    );
    const versionNumber = vNext.rows[0]?.v ?? 1;

    const key = buildFileKey({ teamId, projectId, fileId, versionNumber, originalName: "DESIGN.md" });
    const stream = new Response(Buffer.from(bytes)).body;
    if (!stream) throw new Error("failed to encode DESIGN.md");
    const { etag } = await driver.put(key, stream, { contentType: "text/markdown", sizeBytes: bytes.byteLength });

    if (isNew) {
      await client.query(
        `INSERT INTO project_files (
           id, project_id, kind, name, mime_type, size_bytes, storage_path,
           current_version_id, upload_status, uploaded_by
         ) VALUES ($1, $2, 'design_md', 'DESIGN.md', 'text/markdown', $3, $4, NULL, 'active', $5)`,
        [fileId, projectId, bytes.byteLength, key, uploadedBy],
      );
    }

    const versionId = randomUUID();
    await client.query(
      `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, checksum_sha256, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [versionId, fileId, versionNumber, key, bytes.byteLength, etag, uploadedBy],
    );
    await client.query(
      `UPDATE project_files SET storage_path = $2, size_bytes = $3, current_version_id = $4, mime_type = 'text/markdown'
        WHERE id = $1`,
      [fileId, key, bytes.byteLength, versionId],
    );
    if (owed) await recordBootstrapSkippedRows(client, projectId, [{ fileId, versionId }]);

    await client.query("COMMIT");
    invalidateProjectContext(projectId);
    return { fileId, versionId, versionNumber };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
    if (drive && staged) await drive.lease.remove(staged).catch(() => undefined);
  }
}
