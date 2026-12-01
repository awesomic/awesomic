import { randomUUID } from "node:crypto";
import { parseByteRange } from "@/api/lib/http-range.ts";
import type { ProjectAccessContext } from "@/api/middleware/project-access.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { invalidateProjectContext } from "@/project-context/project-context-helpers.ts";
import { lockProjectFilePaths } from "@/project-files/drive-mirror-files-store.ts";
import { openFilesWrite, resolveFilesRowDrivePath } from "@/project-files/drive-write-through.ts";
import { PRIVATE_CHAT_FILE_STATUS } from "@/project-files/private-chat-files.ts";
import type { ProjectFilePathRow } from "@/project-files/project-file-path.ts";
import { recordProjectActivity } from "@/projects/collaboration.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import { buildFileKey, getStorageDriver, type StorageDriver } from "@/storage/index.ts";
import { type FileRow, safeInlineContentType, stagedChatAttachmentBinding, validateUuid } from "./files-helpers.ts";
import { sandboxedResponseHeaders } from "./sandbox-csp.ts";
import { getStoredFileStream } from "./stored-file-stream.ts";

export const VIDEO_FILE_VERSION_QUERY = "video_version";

/** Headers every project-file byte response carries: its type, nosniff, the fail-closed sandbox CSP and the top-level page rule. */
function servedFileHeaders(
  req: Request,
  contentType: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return { "Content-Type": contentType, ...sandboxedResponseHeaders(contentType, req), ...extra };
}

type FileIdFromUrl = (req: Request) => string;
type VersionNumberFromUrl = (req: Request) => number;
type LoadFile = (fileId: string, viewerUserId?: string | null) => Promise<FileRow | null>;

interface FileContentHandlersDeps {
  pool: PgPool;
  fileIdFromUrl: FileIdFromUrl;
  versionNumberFromUrl: VersionNumberFromUrl;
  loadFile: LoadFile;
  storage?: StorageDriver;
}

interface FileVersionRow {
  version_number: number;
  created_at: string;
  size_bytes: number | string;
  checksum_sha256: string | null;
  change_note: string | null;
}

/** A text save's cap, below the Drive's inline write limit (`DRIVE_INLINE_WRITE_MAX_BYTES`). */
const TEXT_SAVE_MAX_BYTES = 5 * 1024 * 1024;

export function createFileContentHandlers({
  pool,
  fileIdFromUrl,
  versionNumberFromUrl,
  loadFile,
  storage,
}: FileContentHandlersDeps) {
  /**
   * Active files are always readable. A staged chat attachment is readable once
   * the user message it is reserved for is durable: that message already shows
   * the image while its turn waits in the queue, before the worker projects it.
   */
  async function isReadableUpload(file: FileRow, ctx: ProjectAccessContext): Promise<boolean> {
    if (file.upload_status === "active") return true;
    if (file.upload_status === PRIVATE_CHAT_FILE_STATUS) return isAddressedFile(file, ctx);
    const binding = stagedChatAttachmentBinding(file);
    if (!binding) return false;
    const message = await pool.query(
      `SELECT 1 FROM agent_messages WHERE id = $1 AND session_id = $2 AND role = 'user'`,
      [binding.messageId, binding.sessionId],
    );
    return message.rows.length > 0;
  }

  /**
   * The file belongs to the project (and, for a DM file, the DM) the route authorized. A DM
   * file is never served through project access, and a project route never carries a DM.
   */
  function isAddressedFile(file: FileRow, ctx: ProjectAccessContext): boolean {
    return (
      file.project_id === ctx.projectId &&
      !file.deleted_at &&
      (file.private_chat_id ?? null) === (ctx.privateChatId ?? null)
    );
  }

  async function getFile(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const fileId = fileIdFromUrl(req);
    const file = await loadFile(fileId, ctx.userId);
    if (!file || !isAddressedFile(file, ctx)) throw new NotFoundError("file", fileId);
    return jsonResponse({ file });
  }

  async function listVersions(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const fileId = fileIdFromUrl(req);
    const file = await loadFile(fileId, ctx.userId);
    if (!file || !isAddressedFile(file, ctx)) throw new NotFoundError("file", fileId);
    const res = await pool.query<FileVersionRow>(
      `SELECT version_number, created_at, size_bytes, checksum_sha256, change_note
       FROM project_file_versions WHERE file_id = $1 ORDER BY version_number DESC`,
      [fileId],
    );
    const versions = res.rows.map((r) => ({
      version_number: Number(r.version_number),
      created_at: r.created_at,
      size_bytes: Number(r.size_bytes),
      checksum_sha256: r.checksum_sha256,
      change_note: r.change_note,
    }));
    return jsonResponse({ versions });
  }

  async function versionContent(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const fileId = fileIdFromUrl(req);
    const versionNumber = versionNumberFromUrl(req);
    const file = await loadFile(fileId, ctx.userId);
    if (!file || !isAddressedFile(file, ctx)) throw new NotFoundError("file", fileId);
    const res = await pool.query<{ storage_path: string }>(
      `SELECT storage_path FROM project_file_versions WHERE file_id = $1 AND version_number = $2`,
      [fileId, versionNumber],
    );
    const version = res.rows[0];
    if (!version) throw new NotFoundError("file version", `${fileId}/v${versionNumber}`);
    const stream = await getStoredFileStream({ ...file, storage_path: version.storage_path }, storage);
    // Same inline-unsafe MIME neutralisation as `download`/`stream`: HTML/JS/SVG
    // are served as octet-stream so directly opening this URL can't execute
    // script in the app origin. The preview still renders fine — it fetches the
    // bytes and injects them into a sandboxed srcDoc iframe, not via this type.
    return new Response(stream, { headers: servedFileHeaders(req, safeInlineContentType(file.mime_type)) });
  }

  async function download(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const fileId = fileIdFromUrl(req);
    const file = await loadFile(fileId, ctx.userId);
    if (!file || !isAddressedFile(file, ctx)) throw new NotFoundError("file", fileId);
    if (!(await isReadableUpload(file, ctx))) throw new NotFoundError("file", fileId);
    if (!file.storage_path) throw new ValidationError("file has no storage_path");
    const stream = await getStoredFileStream(file, storage);
    return new Response(stream, {
      headers: servedFileHeaders(req, file.mime_type ?? "application/octet-stream", {
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      }),
    });
  }

  async function stream(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const fileId = fileIdFromUrl(req);
    let file = await loadFile(fileId, ctx.userId);
    if (!file || !isAddressedFile(file, ctx)) throw new NotFoundError("file", fileId);
    if (!file.storage_path) throw new ValidationError("file has no storage_path");
    if (file.size_bytes == null) throw new NotFoundError("file", fileId);

    const versions = new URL(req.url).searchParams.getAll(VIDEO_FILE_VERSION_QUERY);
    if (versions.length > 1) throw new ValidationError("Only one video file version is allowed");
    const versionId = versions[0] ?? null;
    // A staged attachment has no versions to pin.
    if (versionId !== null ? file.upload_status !== "active" : !(await isReadableUpload(file, ctx)))
      throw new NotFoundError("file", fileId);
    if (versionId !== null) {
      validateUuid(versionId, VIDEO_FILE_VERSION_QUERY);
      const result = await pool.query<{ storage_path: string; size_bytes: number | string }>(
        "SELECT storage_path, size_bytes FROM project_file_versions WHERE file_id = $1 AND id = $2",
        [fileId, versionId],
      );
      const version = result.rows[0];
      if (!version) throw new NotFoundError("file version", versionId);
      const versionSize = Number(version.size_bytes);
      if (!Number.isSafeInteger(versionSize) || versionSize < 0 || !version.storage_path)
        throw new ValidationError("File version has invalid storage metadata");
      file = { ...file, storage_path: version.storage_path, size_bytes: versionSize };
    }
    // A pinned version must never read a mutable legacy artifact path.
    const selectedFile = file;
    const readStream = (range?: { start: number; end?: number }) =>
      versionId === null
        ? getStoredFileStream(selectedFile, storage, range)
        : (storage ?? getStorageDriver()).getStream(selectedFile.storage_path as string, range);

    // Trust `project_files.size_bytes` — verified during upload assembly. Avoids
    // calling `driver.head()` here, which re-streams the whole file through
    // sha-256 on every Range request (trivial DoS on large video seeks).
    const size = Number(file.size_bytes);
    if (!Number.isSafeInteger(size) || size < 0) throw new ValidationError("file has invalid size_bytes");
    const contentType = safeInlineContentType(file.mime_type);
    const responseHeaders = servedFileHeaders(req, contentType, {
      "Content-Length": String(size),
      "Accept-Ranges": "bytes",
    });

    // Asset downloaders probe remote media with HEAD before caching it. Return
    // the canonical file metadata without opening the storage object.
    if (req.method === "HEAD") return new Response(null, { headers: responseHeaders });

    const rangeHeader = req.headers.get("Range");

    if (rangeHeader) {
      const range = parseByteRange(rangeHeader, size);
      if (!range) {
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${size}` },
        });
      }
      const { start, end } = range;
      const rangeStream = await readStream({ start, end });
      return new Response(rangeStream, {
        status: 206,
        headers: servedFileHeaders(req, contentType, {
          "Content-Range": `bytes ${start}-${end}/${size}`,
          "Content-Length": String(end - start + 1),
          "Accept-Ranges": "bytes",
        }),
      });
    }

    const body = await readStream();
    return new Response(body, {
      headers: responseHeaders,
    });
  }

  async function textSave(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const fileId = fileIdFromUrl(req);
    const file = await loadFile(fileId, ctx.userId);
    if (!file || !isAddressedFile(file, ctx)) throw new NotFoundError("file", fileId);
    if (!file.storage_path) throw new ValidationError("file has no storage_path");

    const ifMatch = req.headers.get("If-Match");
    if (!ifMatch || ifMatch !== file.current_version_id) {
      return jsonResponse({ error: "conflict", current_version_id: file.current_version_id }, 409);
    }

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    if (typeof body.content !== "string") throw new ValidationError("content must be a string");
    const bytes = new TextEncoder().encode(body.content);
    // Bytes, not characters: 5M multi-byte characters are over the Drive's inline write limit.
    if (bytes.byteLength > TEXT_SAVE_MAX_BYTES) throw new ValidationError("content must be ≤5 MB");
    const driver = storage ?? getStorageDriver();
    // Open the Drive before the transaction: the lease open may wait for a
    // slot, and no row lock is held while it does.
    await using filesWrite = await openFilesWrite(ctx.projectId);
    const drive = filesWrite.drive;
    // The bytes move into a hidden Drive temp beside the file before the row
    // lock below, so a slow Drive holds no lock or connection that a chat's
    // save of this file waits on; only the rename that makes them visible runs
    // under the lock, to the path read there.
    let staged = drive
      ? await drive.stageBytes({
          path: await resolveFilesRowDrivePath(pool, ctx.projectId, file),
          bytes,
          teamId: ctx.projectTeamId,
          storage: driver,
        })
      : null;

    // Race-safe version bump: hold a row-lock on the parent file and re-check
    // If-Match against the locked row before anything is written. Only then
    // do the store and the Drive take the bytes, so a save that loses the
    // race gets its 409 without touching either. On rollback an orphan blob
    // is acceptable and GC'd later.
    const client = await pool.connect();
    let versionId = "";
    let vNum = 0;
    let newKey = "";
    try {
      await client.query("BEGIN");
      // A Files rename in flight holds this until Files has its new path.
      if (drive) await lockProjectFilePaths(client, ctx.projectId, "shared");
      const locked = await client.query<ProjectFilePathRow & { current_version_id: string | null }>(
        `SELECT id, name, parent_folder_id, metadata, current_version_id FROM project_files WHERE id = $1 FOR UPDATE`,
        [fileId],
      );
      const currentVersionId = locked.rows[0]?.current_version_id ?? null;
      if (ifMatch !== currentVersionId) {
        await client.query("ROLLBACK");
        return jsonResponse({ error: "conflict", current_version_id: currentVersionId }, 409);
      }
      // Renamed or moved since the bytes were staged: they land at the new path.
      const drivePath =
        drive && locked.rows[0] ? await resolveFilesRowDrivePath(client, ctx.projectId, locked.rows[0]) : null;
      const nextVersion = await client.query<{ next_version: number }>(
        `SELECT COALESCE(MAX(version_number), 0) + 1 AS next_version
         FROM project_file_versions WHERE file_id = $1`,
        [fileId],
      );
      vNum = nextVersion.rows[0]?.next_version ?? 1;
      newKey = buildFileKey({
        teamId: ctx.projectTeamId,
        projectId: ctx.projectId,
        fileId,
        versionNumber: vNum,
        originalName: file.name,
      });
      const stream = new Response(bytes).body;
      if (!stream) throw new ValidationError("failed to create upload stream");
      const { etag } = await driver.put(newKey, stream, {
        contentType: file.mime_type ?? "text/plain",
        sizeBytes: bytes.byteLength,
      });
      versionId = randomUUID();
      await client.query(
        `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, checksum_sha256, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [versionId, fileId, vNum, newKey, bytes.byteLength, etag, ctx.userId || null],
      );
      await client.query(
        `UPDATE project_files SET storage_path = $2, size_bytes = $3, current_version_id = $4
         WHERE id = $1`,
        [fileId, newKey, bytes.byteLength, versionId],
      );
      if (drive && drivePath && staged) {
        const temp = staged;
        staged = null;
        if ((await drive.placeStaged(temp, drivePath, { replace: true })) !== "renamed") {
          // A folder renamed after staging took the staged bytes with it; the sweep removes them.
          await client.query("ROLLBACK");
          return jsonResponse(
            {
              error: "conflict",
              current_version_id: currentVersionId,
              message: "The file was moved while saving. Save again.",
            },
            409,
          );
        }
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "23505") {
        return jsonResponse({ error: "conflict", message: "another writer won the version race" }, 409);
      }
      throw err;
    } finally {
      client.release();
      if (drive && staged) await drive.lease.remove(staged).catch(() => undefined);
    }
    const fresh = await loadFile(fileId, ctx.userId);
    await recordProjectActivity(pool, {
      projectId: ctx.projectId,
      actorUserId: ctx.userId,
      entityKind: "file",
      entityId: fileId,
      action: "updated",
      summary: `Saved a new version of ${file.name}`,
      metadata: { version_number: vNum, version_id: versionId },
    });
    invalidateProjectContext(ctx.projectId);
    return jsonResponse({ file: fresh, version: { id: versionId, version_number: vNum } });
  }

  return { getFile, download, stream, textSave, listVersions, versionContent };
}
