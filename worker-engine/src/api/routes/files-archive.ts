/**
 * Bulk file archive — `POST /api/projects/:projectId/files/archive`.
 *
 * Takes a Files-panel multi-selection (`file_ids` + `folder_ids`) and returns
 * one `.zip` whose entry names are the project-relative paths, so a selected
 * folder keeps its nesting instead of collapsing into a flat download.
 *
 * Lives outside `files.ts` on purpose: that module's public handler surface is
 * pinned by `FILE_ROUTE_KEYS` in its contract test, and this route needs no
 * part of it beyond the shared helpers.
 *
 * Memory is the binding constraint, not CPU. JSZip holds both the inputs and
 * the finished archive in the worker process, and the worker is a singleton —
 * peak is roughly 2x the archive size. The caps below are what keep that
 * bounded; the documented way past them is a streaming store-only ZIP writer
 * (constant memory), never a bigger buffer.
 */

import JSZip from "jszip";
import {
  createProjectAccessMiddleware,
  type ProjectAccessContext,
  projectIdFromPath,
} from "@/api/middleware/project-access.ts";
import type { PgPool } from "@/db/pool.ts";
import { FOLDER_PATHS_CTE, resolveProjectFilePaths } from "@/project-files/project-file-path.ts";
import { NotFoundError, ValidationError, WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import { runInLanes } from "@/shared/run-in-lanes.ts";
import type { StorageDriver } from "@/storage/index.ts";
import { readJsonBody } from "../utils.ts";
import { validateUuid } from "./files-helpers.ts";
import { getStoredFileSize, getStoredFileStream } from "./stored-file-stream.ts";

// ────────────────────────────────────────────────────────────────────
// Caps
// ────────────────────────────────────────────────────────────────────

/** `file_ids` + `folder_ids` accepted in one request, before folder expansion. */
export const ARCHIVE_MAX_SELECTION_IDS = 500;

/**
 * The body is two lists of UUIDs and nothing else, so its size is derived from
 * the selection cap rather than guessed: 500 ids at 38 bytes of quoted UUID plus
 * a comma, both lists, plus room for the key names and whitespace. A body larger
 * than this cannot be a valid selection, so it is refused before it is parsed.
 */
export const ARCHIVE_MAX_BODY_BYTES = ARCHIVE_MAX_SELECTION_IDS * 2 * 40 + 512;
/** Files in the resolved set, after folder expansion. */
export const ARCHIVE_MAX_FILES = 2000;
/** Declared bytes of the resolved set. Roughly 2x this is the worker's peak. */
export const ARCHIVE_MAX_TOTAL_BYTES = 250 * 1024 * 1024;

/**
 * Concurrent storage reads. A `Promise.all` over the file cap would open 2000
 * Spaces connections and pin the whole selection in memory at once.
 */
const ARCHIVE_READ_CONCURRENCY = 4;

const log = createLogger("files-archive");

const ARCHIVE_FALLBACK_FILE_NAME = "project-files.zip";
const SKIPPED_MANIFEST_NAME = "_skipped.txt";

// ────────────────────────────────────────────────────────────────────
// Pure helpers (exported for focused tests)
// ────────────────────────────────────────────────────────────────────

/**
 * Why a selected row produced no bytes. Reader-facing copy: it is written
 * verbatim into `_skipped.txt`, which outlives the toast.
 */
export type ArchiveSkipReason = "no stored bytes" | "upload not finished" | "unknown size" | "read failed";

export interface ArchiveCandidateRow {
  id: string;
  name: string;
  parent_folder_id: string | null;
  metadata: unknown;
  kind: string;
  mime_type: string | null;
  size_bytes: number | string | null;
  storage_path: string | null;
  storage_backend: string;
  upload_status: string;
  updated_at: string | Date | null;
}

/** Stripped from entry and archive names: a raw control byte in a filename is
 *  how a zip entry smuggles a terminal escape past a listing. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/**
 * Turn a resolved project-relative path into a ZIP entry name that cannot
 * escape the archive root.
 *
 * Legacy `project_files` rows store a full slash path in `name`, so anything
 * can arrive here: a leading `/`, a `..` segment, a `\` separator. A `..` is
 * replaced rather than dropped so the entry keeps a recognisable shape instead
 * of quietly re-rooting one directory higher.
 */
export function sanitizeArchiveEntryName(rawPath: string): string {
  const segments = rawPath
    .split(/[\\/]+/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && segment !== ".")
    .map((segment) => (segment === ".." ? "__" : segment.replace(CONTROL_CHARS, "")))
    .filter((segment) => segment.length > 0);
  const joined = segments.join("/");
  return joined.length > 0 ? joined : "file";
}

/**
 * Assign a unique archive entry name per row, stably.
 *
 * `project_files` genuinely carries duplicate identities today, so two rows can
 * resolve to the same path. Sorting by `(path, id)` first makes which row keeps
 * the bare name deterministic across requests.
 *
 * Deliberately not `chooseAvailableFileName` from `files-helpers.ts`: that one
 * owns a different unit — a leaf filename inside one folder, truncated to the
 * `project_files.name` column limit. Truncating a full archive path at 240
 * characters would cut mid-directory and change the tree the user unzips.
 */
export function assignArchiveEntryNames(rows: readonly { id: string; path: string }[]): Map<string, string> {
  const ordered = [...rows].sort((a, b) => (a.path === b.path ? (a.id < b.id ? -1 : 1) : a.path < b.path ? -1 : 1));
  const taken = new Set<string>();
  const assigned = new Map<string, string>();
  for (const row of ordered) {
    const name = nextFreeEntryName(row.path, taken);
    taken.add(name.toLowerCase());
    assigned.set(row.id, name);
  }
  return assigned;
}

/** `logo.png` then `logo (2).png` then `logo (3).png` — suffix before the extension. */
function nextFreeEntryName(path: string, taken: ReadonlySet<string>): string {
  if (!taken.has(path.toLowerCase())) return path;
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  const hasExtension = dot > slash + 1 && dot < path.length - 1;
  const stem = hasExtension ? path.slice(0, dot) : path;
  const ext = hasExtension ? path.slice(dot) : "";
  for (let i = 2; i <= 1000; i += 1) {
    const candidate = `${stem} (${i})${ext}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  throw new ValidationError("Too many files in this selection share the same name.");
}

const STORED_MIME_EXACT = new Set(["application/pdf", "application/zip"]);
const STORED_MIME_PREFIXES = ["image/", "video/", "audio/"] as const;

/**
 * Deflating a JPEG spends CPU for ~0 bytes, so already-compressed payloads are
 * stored. SVG is XML wearing an `image/` prefix — it deflates well.
 */
export function archiveEntryCompression(mimeType: string | null): "STORE" | "DEFLATE" {
  const mime = (mimeType ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
  if (mime === "image/svg+xml") return "DEFLATE";
  if (STORED_MIME_EXACT.has(mime)) return "STORE";
  if (STORED_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix))) return "STORE";
  return "DEFLATE";
}

function megabytes(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

/**
 * The 413 body the user actually reads. `ui/src/api/error-message.ts` decides
 * between `message` and `error` by whether the string contains whitespace, so a
 * single-token value like `archive_too_large` would be humanised into a label
 * and the real reason would never reach the toast.
 */
export function archiveSizeLimitMessage(totalBytes: number, capBytes: number): string {
  return `This selection is ${megabytes(totalBytes)} MB. The download limit is ${megabytes(capBytes)} MB — pick fewer files.`;
}

/** The folder expansion stops reading one row past the cap, so the exact count
 *  of an oversized selection is never known — only that it is over. */
export function archiveFileCountLimitMessage(capFiles: number): string {
  return `This selection has more than ${capFiles} files. The download limit is ${capFiles} files — pick fewer folders.`;
}

/** `<project name>-files.zip`, falling back when the project name is blank. */
export function archiveFileName(projectName: string | null | undefined): string {
  const trimmed = (projectName ?? "").trim();
  if (!trimmed) return ARCHIVE_FALLBACK_FILE_NAME;
  const safe = trimmed.replace(CONTROL_CHARS, " ").replace(/[\\/]/g, " ").replace(/\s+/g, " ").trim();
  return safe ? `${safe}-files.zip` : ARCHIVE_FALLBACK_FILE_NAME;
}

/** One `<path> — <reason>` per line, sorted, so the listing is stable. */
export function formatSkippedManifest(entries: readonly { path: string; reason: ArchiveSkipReason }[]): string {
  const lines = [...entries]
    .sort((a, b) => (a.path === b.path ? 0 : a.path < b.path ? -1 : 1))
    .map((entry) => `${entry.path} — ${entry.reason}`);
  return ["These items were part of your selection but are not in this archive:", "", ...lines, ""].join("\n");
}

/**
 * Classify one selected row before any bytes are read.
 *
 * `size_bytes` is a BIGINT and arrives as a string. A value that will not
 * coerce to a finite number cannot be admitted to the byte cap — counting it as
 * 0 would let a single bad row walk past the memory ceiling — so the row is
 * skipped visibly instead of being silently sized at zero.
 */
export function classifyArchiveRow(
  row: ArchiveCandidateRow,
): { readable: true; size: number } | { readable: false; reason: ArchiveSkipReason } {
  if (row.upload_status !== "active") return { readable: false, reason: "upload not finished" };
  if (!row.storage_path) return { readable: false, reason: "no stored bytes" };
  // `Number(null)` and `Number("")` are both 0, which is precisely the silent
  // zero this guard exists to prevent — an unsized row would then pass the byte
  // cap for free. Reject the absent value before coercing.
  const raw = row.size_bytes;
  if (raw === null || (typeof raw === "string" && raw.trim() === "")) {
    return { readable: false, reason: "unknown size" };
  }
  const size = Number(raw);
  if (!Number.isFinite(size) || size < 0) return { readable: false, reason: "unknown size" };
  return { readable: true, size };
}

/** Run `fn` over `items` with at most `limit` in flight, preserving order. */
async function mapInLanes<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  await runInLanes(items, limit, async (item, index) => {
    results[index] = await fn(item);
  });
  return results;
}

/** JSZip writes DOS timestamps, which cannot represent anything before 1980. */
function archiveEntryDate(raw: string | Date | null): Date | undefined {
  if (raw === null) return undefined;
  const date = raw instanceof Date ? raw : new Date(raw);
  const time = date.getTime();
  if (!Number.isFinite(time) || date.getUTCFullYear() < 1980) return undefined;
  return date;
}

function parseIdList(raw: unknown, field: string): string[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new ValidationError(`${field} must be an array of UUIDs`);
  const seen = new Set<string>();
  for (const entry of raw) seen.add(validateUuid(entry, field));
  return [...seen];
}

// ────────────────────────────────────────────────────────────────────
// Route
// ────────────────────────────────────────────────────────────────────

const ARCHIVE_ROW_COLUMNS = `pf.id::text AS id, pf.name, pf.parent_folder_id::text AS parent_folder_id,
                pf.metadata, pf.kind, pf.mime_type, pf.size_bytes, pf.storage_path,
                pf.storage_backend, pf.upload_status, pf.updated_at`;

export function createFilesArchiveRoutes(pool: PgPool, storage?: StorageDriver) {
  const { withProjectAccess } = createProjectAccessMiddleware(pool);

  // Matches the post-strip path (Caddy + vite strip `/api`).
  const archivePattern = /^\/projects\/([a-f0-9-]{36})\/files\/archive$/;

  /**
   * Resolve the selection into `project_files` rows.
   *
   * Every requested id must exist in THIS project: a 404 for one id fails the
   * whole request rather than quietly returning a smaller archive, so a
   * cross-project id can never be probed by diffing entry counts.
   */
  async function resolveSelectedRows(
    projectId: string,
    fileIds: readonly string[],
    folderIds: readonly string[],
  ): Promise<{ rows: ArchiveCandidateRow[]; folderPaths: string[] }> {
    const byId = new Map<string, ArchiveCandidateRow>();
    let folderPaths: string[] = [];

    if (fileIds.length > 0) {
      const res = await pool.query<ArchiveCandidateRow>(
        `SELECT ${ARCHIVE_ROW_COLUMNS}
           FROM project_files pf
          WHERE pf.project_id = $1 AND pf.deleted_at IS NULL AND pf.private_chat_id IS NULL AND pf.id = ANY($2::uuid[])`,
        [projectId, [...fileIds]],
      );
      for (const row of res.rows) byId.set(row.id, row);
      const missing = fileIds.find((id) => !byId.has(id));
      if (missing) throw new NotFoundError("file", missing);
    }

    if (folderIds.length > 0) {
      const found = await pool.query<{ id: string }>(
        `SELECT id::text AS id
           FROM project_folders
          WHERE project_id = $1 AND deleted_at IS NULL AND id = ANY($2::uuid[])`,
        [projectId, [...folderIds]],
      );
      const present = new Set(found.rows.map((row) => row.id));
      const missing = folderIds.find((id) => !present.has(id));
      if (missing) throw new NotFoundError("folder", missing);

      // `folder_paths.ancestry` is `[root, …, self]`, so overlapping it with the
      // selection is exactly "this folder is one of the selected folders, or a
      // descendant of one" — the recursion, cycle guard and depth cap all come
      // from the shared CTE rather than a second copy of the walk.
      const res = await pool.query<ArchiveCandidateRow>(
        `${FOLDER_PATHS_CTE}
         SELECT ${ARCHIVE_ROW_COLUMNS}
           FROM project_files pf
          WHERE pf.project_id = $1
            AND pf.deleted_at IS NULL
            AND pf.private_chat_id IS NULL
            AND pf.parent_folder_id IN (
                  SELECT fp.id FROM folder_paths fp WHERE fp.ancestry && $2::uuid[]
                )
          LIMIT $3`,
        // One row past the cap is enough to refuse: a huge folder must never be
        // read into memory just to learn that it is over the limit.
        [projectId, [...folderIds], ARCHIVE_MAX_FILES + 1],
      );
      for (const row of res.rows) byId.set(row.id, row);

      // Empty folders in the selected subtrees — selected directly or nested —
      // so they unzip as folders instead of vanishing. A folder holding anything
      // live already gets its place from the entries below it.
      const folders = await pool.query<{ folder_path: string }>(
        `${FOLDER_PATHS_CTE}
         SELECT fp.path AS folder_path
           FROM folder_paths fp
          WHERE fp.ancestry && $2::uuid[]
            AND NOT EXISTS (
                  SELECT 1 FROM project_folders child
                   WHERE child.parent_folder_id = fp.id AND child.deleted_at IS NULL
                )
            AND NOT EXISTS (
                  SELECT 1 FROM project_files f
                   WHERE f.parent_folder_id = fp.id AND f.deleted_at IS NULL
                )
          LIMIT $3`,
        [projectId, [...folderIds], ARCHIVE_MAX_FILES + 1],
      );
      folderPaths = folders.rows.map((row) => row.folder_path);
    }

    return { rows: [...byId.values()], folderPaths };
  }

  async function loadArchiveFileName(projectId: string): Promise<string> {
    const res = await pool.query<{ name: string | null }>(`SELECT name FROM projects WHERE id = $1`, [projectId]);
    return archiveFileName(res.rows[0]?.name);
  }

  async function archiveHandler(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    // `readJsonBody` is the repository's request-integrity boundary: it enforces
    // the byte cap, rejects a truncated or corrupted body, and already refuses a
    // non-object, so the shape check below it would be dead weight.
    const payload = await readJsonBody<Record<string, unknown>>(req, { maxBytes: ARCHIVE_MAX_BODY_BYTES });
    const fileIds = parseIdList(payload.file_ids, "file_ids");
    const folderIds = parseIdList(payload.folder_ids, "folder_ids");
    const selectionCount = fileIds.length + folderIds.length;
    if (selectionCount === 0) throw new ValidationError("Select at least one file or folder to download.");
    if (selectionCount > ARCHIVE_MAX_SELECTION_IDS) {
      throw new ValidationError(
        `You selected ${selectionCount} items. Download at most ${ARCHIVE_MAX_SELECTION_IDS} at a time.`,
      );
    }

    const { rows, folderPaths } = await resolveSelectedRows(ctx.projectId, fileIds, folderIds);
    if (rows.length === 0 && folderPaths.length === 0) {
      throw new ValidationError("Nothing in this selection has any files to download.");
    }
    if (rows.length > ARCHIVE_MAX_FILES) {
      throw new WorkerError(archiveFileCountLimitMessage(ARCHIVE_MAX_FILES), "ARCHIVE_TOO_LARGE", 413);
    }
    if (folderPaths.length > ARCHIVE_MAX_FILES) {
      throw new WorkerError(
        `This selection has more than ${ARCHIVE_MAX_FILES} empty folders. Pick fewer folders.`,
        "ARCHIVE_TOO_LARGE",
        413,
      );
    }

    // Names come from the TS resolver for every row, skipped ones included —
    // `_skipped.txt` has to name a path the user recognises. `RESOLVED_PATH_SQL`
    // is filter-only by design and would hand back a stale path after a rename.
    const paths = await resolveProjectFilePaths(pool, ctx.projectId, rows);

    const readable: { row: ArchiveCandidateRow; size: number }[] = [];
    const skipped: { path: string; reason: ArchiveSkipReason }[] = [];
    const unsized: ArchiveCandidateRow[] = [];
    for (const row of rows) {
      const verdict = classifyArchiveRow(row);
      if (verdict.readable) readable.push({ row, size: verdict.size });
      else if (verdict.reason === "unknown size") unsized.push(row);
      else skipped.push({ path: sanitizeArchiveEntryName(paths.get(row.id) ?? row.name), reason: verdict.reason });
    }

    // `generated_artifact` rows are stored with `size_bytes = NULL`, so the
    // catalog alone cannot admit them to the byte cap — and dropping them would
    // exclude the one kind of file the product exists to produce from every
    // bulk download. Ask the object itself instead. A row nothing can size
    // stays skipped, so the cap is still decided on real numbers.
    const probed = await mapInLanes(unsized, ARCHIVE_READ_CONCURRENCY, async (row) => ({
      row,
      size: await getStoredFileSize(row, storage),
    }));
    for (const { row, size } of probed) {
      if (size === null) {
        skipped.push({ path: sanitizeArchiveEntryName(paths.get(row.id) ?? row.name), reason: "unknown size" });
      } else {
        readable.push({ row, size });
      }
    }

    // Declared bytes decide admission before a single object is opened.
    const totalBytes = readable.reduce((sum, entry) => sum + entry.size, 0);
    if (totalBytes > ARCHIVE_MAX_TOTAL_BYTES) {
      throw new WorkerError(archiveSizeLimitMessage(totalBytes, ARCHIVE_MAX_TOTAL_BYTES), "ARCHIVE_TOO_LARGE", 413);
    }

    const entryNames = assignArchiveEntryNames(
      readable.map(({ row }) => ({ id: row.id, path: sanitizeArchiveEntryName(paths.get(row.id) ?? row.name) })),
    );

    // A storage read that fails after the response has started streaming cannot
    // be signalled, so the archive is built whole and only then returned. That
    // is the other reason the cap above stays low.
    const loaded = await mapInLanes(readable, ARCHIVE_READ_CONCURRENCY, async ({ row }) => {
      try {
        const stream = await getStoredFileStream(row, storage);
        return { row, bytes: new Uint8Array(await new Response(stream).arrayBuffer()) };
      } catch (err) {
        // The user still learns about it (header + `_skipped.txt`), but a file
        // the catalog says is `active` with a `storage_path` that will not read
        // is an infrastructure fact, not a user mistake — losing it here is how
        // a storage outage looks like "some files were links".
        log.warn("archive entry read failed", {
          project_id: ctx.projectId,
          file_id: row.id,
          storage_backend: row.storage_backend,
          err: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
        });
        return { row, bytes: null };
      }
    });

    const zip = new JSZip();
    const folderEntryNames = folderPaths.map(sanitizeArchiveEntryName);
    for (const folderName of folderEntryNames) zip.folder(folderName);
    let fileCount = 0;
    for (const { row, bytes } of loaded) {
      const entryName = entryNames.get(row.id) as string;
      if (bytes === null) {
        skipped.push({ path: entryName, reason: "read failed" });
        continue;
      }
      zip.file(entryName, bytes, {
        binary: true,
        date: archiveEntryDate(row.updated_at),
        compression: archiveEntryCompression(row.mime_type),
        compressionOptions: { level: 1 },
      });
      fileCount += 1;
    }

    if (fileCount === 0 && folderPaths.length === 0) {
      throw new ValidationError(
        "None of the selected items had anything to download — they are links, still uploading, or empty.",
      );
    }

    if (skipped.length > 0) {
      // The manifest never renames a real file: it takes the next free name if
      // the project genuinely contains a root-level `_skipped.txt`.
      const taken = new Set([...entryNames.values(), ...folderEntryNames].map((name) => name.toLowerCase()));
      zip.file(nextFreeEntryName(SKIPPED_MANIFEST_NAME, taken), formatSkippedManifest(skipped), {
        compression: "DEFLATE",
        compressionOptions: { level: 1 },
      });
    }

    // `arraybuffer`, not `uint8array`: an ArrayBuffer is a valid `BodyInit`.
    const bytes = await zip.generateAsync({ type: "arraybuffer" });
    const fileName = await loadArchiveFileName(ctx.projectId);

    return new Response(bytes, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
        "Content-Length": String(bytes.byteLength),
        "X-Archive-File-Count": String(fileCount),
        "X-Archive-Skipped-Count": String(skipped.length),
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  // "view", not "edit": downloading what you can already see is a read.
  const archive = withProjectAccess(projectIdFromPath(archivePattern), "view")(archiveHandler);

  return { archive };
}
