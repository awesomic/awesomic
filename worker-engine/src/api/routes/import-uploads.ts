/**
 * Import-uploads route — Feature 08, PR2 D5/D6.
 *
 * Three-phase upload for `file_folder` imports, mirroring `/files/`
 * (init → PUT bytes → complete) but living under its own URL prefix
 * because the lifecycle is genuinely different:
 *
 *   - `imports.task_id` cascades on task delete (migration 064);
 *     project_files do not.
 *   - Blob cleanup on import DELETE is synchronous (decision 3A); the
 *     `/files/` route uses soft-delete + GC.
 *   - `imports.status` carries `pending → ready` semantics that
 *     project_files don't have.
 *
 * Endpoints:
 *
 *   POST /uploads/imports/:id/init
 *     Validates that (a) the import row exists, (b) the caller owns
 *     its task, (c) it's still `status='pending'` (idempotent: an
 *     already-ready row returns 200 with `{already_ready: true}` so the
 *     UI's per-file failure-recovery path doesn't have to special-case).
 *     Creates the destination directory `_imports/{id}/`.
 *
 *   PUT /uploads/imports/:id/<encoded_path>
 *     Streams the request body to `_imports/{id}/<path>`. Path goes
 *     through `resolveImportFilePath` (mcp-import.ts) which refuses any
 *     traversal that escapes the import directory. Honours
 *     `Content-Length` for a soft size cap (per-file 20 MB, matching the
 *     CodeFolderModal cap).
 *
 *   POST /uploads/imports/:id/complete
 *     Walks `_imports/{id}/` recursively, sums `size_bytes`, flips the
 *     row to `status='ready'`. Idempotent on already-ready rows.
 *
 * Ownership: every operation runs through `requireTaskOwnerOrAdmin` via
 * the import's task_id — exactly the pattern routes/imports.ts already
 * uses for list/create/delete.
 */

import { mkdir, readdir, stat, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { requireTaskOwnerOrAdmin } from "@/api/middleware/require-owner.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { classifyFileForUpload, describeRejectReason } from "@/imports/file-type-policy.ts";
import { resolveImportFilePath } from "@/imports/import-paths.ts";
import { ARTIFACT_PATHS } from "@/shared/artifact-paths.ts";
import { isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import type { ImportStatus, ImportType } from "@/shared/types/imports.ts";
import type { AuthContext } from "../middleware/auth.ts";

const log = createLogger("import-uploads-route");

const IMPORTS_ROOT = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR, ARTIFACT_PATHS.IMPORTS_DIR);

/**
 * Per-file size cap. Matches `CodeFolderModal.tsx` `CAP_BYTES = 20 MB`
 * — that's the total selection cap, but no individual file in a code
 * folder will exceed it either, so the per-file enforcement here is the
 * server-side belt to the UI's suspenders.
 */
const PER_FILE_BYTE_CAP = 20 * 1024 * 1024;

/**
 * Total per-import byte budget enforced server-side at PUT time.
 *
 * Without this, an authenticated client could PUT N×20 MB blobs at
 * arbitrary paths under one pending import and exhaust the artifacts
 * volume. The UI clamps the *selection* to 20 MB, so we mirror that here
 * with a small headroom (5%) for content-length / disk-block accounting.
 *
 * Codex review #351 — high-severity disk-exhaustion finding.
 */
const PER_IMPORT_TOTAL_BYTE_CAP = Math.floor(20 * 1024 * 1024 * 1.05);

/**
 * In-process lock keyed by import id. UI uploads up to 4 files in parallel
 * (`imports-store.ts:uploadCodeFolderBytes`); two PUTs to the same import
 * would otherwise both compute `alreadyOnDisk` from a stale snapshot,
 * each pass the cap check, and the resulting on-disk total could exceed
 * `PER_IMPORT_TOTAL_BYTE_CAP`. Codex review #2 high-severity finding.
 *
 * The serialisation is bounded to PUTs for the SAME import — different
 * imports run in parallel as before. Bun runs a single process per
 * worker container, so an in-memory map is the right tier for this
 * coordination; switching to horizontal scaling later would require a
 * DB-backed counter (atomic UPDATE on a pending_bytes column).
 */
const importUploadLocks = new Map<string, Promise<unknown>>();

/**
 * Run `fn` while holding an exclusive lock for `importId`. Subsequent
 * callers queue behind in arrival order. The lock cleans itself up when
 * the queue drains, so long-lived servers don't accumulate one entry per
 * import id ever seen.
 */
export async function withImportLock<T>(importId: string, fn: () => Promise<T>): Promise<T> {
  const prev = importUploadLocks.get(importId) ?? Promise.resolve();
  const settled = prev.then(fn, fn);
  importUploadLocks.set(importId, settled);
  try {
    return await settled;
  } finally {
    // Only clear the slot if no one else queued behind us — preserves
    // ordering for callers that arrived during this PUT.
    if (importUploadLocks.get(importId) === settled) {
      importUploadLocks.delete(importId);
    }
  }
}

interface ImportLookupRow {
  id: string;
  task_id: string;
  type: ImportType;
  status: ImportStatus;
  payload: Record<string, unknown> | null;
}

interface ManifestFile {
  path: string;
  size: number;
}

/**
 * Pull the file_folder manifest out of `imports.payload`. Tolerant of legacy
 * rows / partial payloads — anything that isn't a `{path: string}` entry is
 * skipped rather than crashing the complete handler.
 */
function manifestFilesFromPayload(payload: Record<string, unknown> | null): ManifestFile[] {
  if (!payload || typeof payload !== "object") return [];
  const raw = (payload as { files?: unknown }).files;
  if (!Array.isArray(raw)) return [];
  const out: ManifestFile[] = [];
  for (const f of raw) {
    if (!f || typeof f !== "object") continue;
    const obj = f as { path?: unknown; size?: unknown };
    if (typeof obj.path !== "string" || obj.path.length === 0) continue;
    const size = typeof obj.size === "number" && obj.size >= 0 ? obj.size : 0;
    out.push({ path: obj.path, size });
  }
  return out;
}

/** Extract the `:id` from `/uploads/imports/:id/<...>`. Returns null if the path doesn't match. */
function extractImportId(pathname: string): string | null {
  const m = pathname.match(/^\/uploads\/imports\/([a-f0-9-]{36})(?:\/|$)/);
  return m?.[1] ?? null;
}

/**
 * Extract the per-file relative path from `/uploads/imports/:id/<rest>`.
 * Returns null if no path part is present.
 */
function extractRelPath(pathname: string, importId: string): string | null {
  const prefix = `/uploads/imports/${importId}/`;
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  if (!rest) return null;
  // The PUT body URL was built via encodeURIComponent on each segment.
  // decodeURIComponent restores the original slash-separated path.
  try {
    return decodeURIComponent(rest);
  } catch {
    return null;
  }
}

async function loadImport(pool: PgPool, importId: string): Promise<ImportLookupRow | null> {
  const r = await pool.query<ImportLookupRow>(`SELECT id, task_id, type, status, payload FROM imports WHERE id = $1`, [
    importId,
  ]);
  return r.rows[0] ?? null;
}

/** Recursively sum bytes under a directory; returns 0 if the dir is missing. */
async function sumDirSize(dir: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
  for (const entry of entries) {
    const full = join(dir, String(entry.name));
    if (entry.isDirectory()) {
      total += await sumDirSize(full);
    } else if (entry.isFile()) {
      const s = await stat(full);
      total += s.size;
    }
  }
  return total;
}

export function createImportUploadsHandlers(pool: PgPool) {
  // ── POST /uploads/imports/:id/init ─────────────────────────────────
  async function uploadInit(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const importId = extractImportId(url.pathname);
    if (!importId || !isValidUUID(importId)) {
      throw new ValidationError("import id must be a UUID");
    }

    const row = await loadImport(pool, importId);
    if (!row) throw new NotFoundError("Import", importId);
    await requireTaskOwnerOrAdmin(pool, row.task_id, ctx);

    if (row.type !== "file_folder") {
      // Other types don't carry user bytes — web_grab is server-driven, project
      // is reference-only. Keep the route narrow so future types opt in
      // explicitly.
      throw new ValidationError(`upload not supported for type=${row.type}`);
    }

    if (row.status === "ready") {
      // Idempotent — UI may retry init after a transient failure.
      return jsonResponse({ already_ready: true });
    }
    if (row.status !== "pending") {
      throw new ValidationError(`upload init refused — import status=${row.status}`);
    }

    const importDir = resolve(join(IMPORTS_ROOT, importId));
    await mkdir(importDir, { recursive: true });
    return jsonResponse({ ok: true });
  }

  // ── PUT /uploads/imports/:id/<rel-path> ───────────────────────────
  async function streamUpload(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const importId = extractImportId(url.pathname);
    if (!importId || !isValidUUID(importId)) {
      throw new ValidationError("import id must be a UUID");
    }
    // ID parsed — serialise the rest of the handler per import so the
    // total-cap check uses an authoritative on-disk snapshot. Without
    // this, parallel PUTs from the UI's 4-way uploader observe the
    // same `alreadyOnDisk` and each pass the cap (Codex review #2).
    return await withImportLock(importId, async () => {
      return await streamUploadLocked(req, ctx, importId, url.pathname);
    });
  }

  async function streamUploadLocked(
    req: Request,
    ctx: AuthContext,
    importId: string,
    pathname: string,
  ): Promise<Response> {
    const relPath = extractRelPath(pathname, importId);
    if (!relPath) throw new ValidationError("missing relative path");

    const row = await loadImport(pool, importId);
    if (!row) throw new NotFoundError("Import", importId);
    await requireTaskOwnerOrAdmin(pool, row.task_id, ctx);
    if (row.type !== "file_folder") {
      throw new ValidationError(`upload not supported for type=${row.type}`);
    }
    if (row.status !== "pending") {
      // Reject after status flipped to 'ready' (complete fired) — accepting
      // bytes after complete would corrupt the size_bytes accounting.
      return jsonResponse({ error: "conflict", reason: `status=${row.status}` }, 409);
    }

    // Strict file-type allowlist — refuse executables, archives, fonts,
    // audio/video, legacy Office, and unknown formats at the upload boundary.
    // Runs BEFORE manifest membership: a "not in manifest" message for an
    // `.exe` would mislead the user into adding it to the manifest and
    // retrying. Policy is the authoritative security gate; UI does the
    // same check client-side as a UX courtesy.
    const classification = classifyFileForUpload(relPath);
    if (!classification.ok) {
      return jsonResponse(
        {
          error: "unsupported_file_type",
          reason: classification.reason,
          ext: classification.ext,
          message: describeRejectReason(classification.reason, classification.ext),
        },
        422,
      );
    }

    // Codex review #351 high-severity finding — manifest membership.
    // Without this, an authenticated client can PUT to ANY path under the
    // pending import (e.g. `huge1.txt`, `huge2.txt`, ...) and `complete`
    // would happily sum every file regardless. Enforce manifest membership
    // server-side: refuse PUTs whose relPath isn't in `payload.files`.
    const manifest = manifestFilesFromPayload(row.payload);
    const manifestEntry = manifest.find((m) => m.path === relPath);
    if (!manifestEntry) {
      return jsonResponse(
        {
          error: "not_in_manifest",
          reason: `path '${relPath}' is not in the import's payload.files manifest`,
        },
        422,
      );
    }

    // Soft size guard — Bun.serve gives us a stream, not a buffer, so we
    // honour the Content-Length header rather than measuring bytes inline.
    const contentLength = Number(req.headers.get("Content-Length") ?? 0);
    if (Number.isFinite(contentLength) && contentLength > PER_FILE_BYTE_CAP) {
      return jsonResponse({ error: "payload_too_large", max_bytes: PER_FILE_BYTE_CAP }, 413);
    }

    // Codex review #351 high-severity finding — total per-import cap.
    // Even with the per-file cap, a manifest with N entries would let the
    // total grow to N × 20 MB. Bound the cumulative bytes already on disk
    // for THIS import so a malicious client can't fan out.
    const importDirPath = resolve(join(IMPORTS_ROOT, importId));
    const alreadyOnDisk = await sumDirSize(importDirPath);
    if (alreadyOnDisk + Math.max(contentLength, 0) > PER_IMPORT_TOTAL_BYTE_CAP) {
      return jsonResponse(
        {
          error: "import_total_exceeded",
          max_bytes: PER_IMPORT_TOTAL_BYTE_CAP,
          already_on_disk: alreadyOnDisk,
        },
        413,
      );
    }

    // resolveImportFilePath enforces no-escape (`..` segments, absolute
    // paths) — this is the authoritative path-traversal guard, not the
    // decodeURIComponent above.
    const target = resolveImportFilePath(importId, relPath);
    await mkdir(dirname(target), { recursive: true });

    if (!req.body) throw new ValidationError("request body required");

    const file = Bun.file(target);
    const writer = file.writer();
    const reader = req.body.getReader();
    let written = 0;
    const totalBudgetRemaining = PER_IMPORT_TOTAL_BYTE_CAP - alreadyOnDisk;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        written += value.byteLength;
        if (written > PER_FILE_BYTE_CAP) {
          await writer.end();
          await unlink(target).catch(() => undefined);
          return jsonResponse({ error: "payload_too_large", max_bytes: PER_FILE_BYTE_CAP }, 413);
        }
        // Inline the total-budget guard — Content-Length may be missing or
        // forged, so check actual streamed bytes too.
        if (written > totalBudgetRemaining) {
          await writer.end();
          await unlink(target).catch(() => undefined);
          return jsonResponse(
            {
              error: "import_total_exceeded",
              max_bytes: PER_IMPORT_TOTAL_BYTE_CAP,
              already_on_disk: alreadyOnDisk,
            },
            413,
          );
        }
        writer.write(value);
      }
      await writer.end();
    } catch (err) {
      // Best-effort cleanup so a half-written file doesn't get counted by
      // the complete handler's `sumDirSize`.
      await unlink(target).catch(() => undefined);
      throw err;
    }

    return jsonResponse({ ok: true, bytes: written });
  }

  // ── POST /uploads/imports/:id/complete ────────────────────────────
  async function uploadComplete(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const importId = extractImportId(url.pathname);
    if (!importId || !isValidUUID(importId)) {
      throw new ValidationError("import id must be a UUID");
    }
    // Codex review #3 high-severity finding — `complete` MUST run under
    // the same per-import lock as `streamUpload`. Without this, a client
    // could call complete while a PUT is still streaming and the row
    // would settle as `ready` with truncated bytes. The lock makes the
    // PUT vs complete pair atomic per import.
    return await withImportLock(importId, async () => {
      return await uploadCompleteLocked(ctx, importId);
    });
  }

  async function uploadCompleteLocked(ctx: AuthContext, importId: string): Promise<Response> {
    const row = await loadImport(pool, importId);
    if (!row) throw new NotFoundError("Import", importId);
    await requireTaskOwnerOrAdmin(pool, row.task_id, ctx);
    if (row.type !== "file_folder") {
      throw new ValidationError(`upload not supported for type=${row.type}`);
    }
    if (row.status === "ready") {
      // Idempotent — replays after a transient client error are fine.
      return jsonResponse({ already_ready: true });
    }
    if (row.status !== "pending") {
      return jsonResponse({ error: "conflict", reason: `status=${row.status}` }, 409);
    }

    const importDir = resolve(join(IMPORTS_ROOT, importId));
    const sizeBytes = await sumDirSize(importDir);

    // Codex review #3 high-severity finding — manifest validation must
    // also check `stat.size` against the declared `payload.files[].size`.
    // Without size validation, a client could upload 0 bytes for a file
    // declared as 100 KB and complete would mark the row `ready`,
    // letting downstream agents read truncated context.
    //
    // We classify each manifest entry as: missing | short | ok.
    //   - missing: path not on disk / not a regular file / traversal-rejected
    //   - short:   on disk but `stat.size < manifest.size` (truncated)
    //   - ok:      stat.size === manifest.size (or both are 0)
    //
    // We allow `stat.size > manifest.size` only because the per-file cap
    // already bounds the upper end at PER_FILE_BYTE_CAP and the total
    // is bounded at PER_IMPORT_TOTAL_BYTE_CAP. The manifest may have
    // declared `size: 0` for a "size unknown at staging time" case, in
    // which case any non-negative actual size is accepted.
    const manifest = manifestFilesFromPayload(row.payload);
    const missing: string[] = [];
    const truncated: Array<{ path: string; declared: number; actual: number }> = [];
    for (const f of manifest) {
      let target: string;
      try {
        target = resolveImportFilePath(importId, f.path);
      } catch {
        // Manifest entry escapes the import dir — treat as missing rather
        // than crashing the complete; extractor already rejects these.
        missing.push(f.path);
        continue;
      }
      try {
        const s = await stat(target);
        if (!s.isFile()) {
          missing.push(f.path);
          continue;
        }
        // `manifest.size` of 0 is "size not declared" — don't size-check.
        // For declared sizes, accept stat.size >= declared (per-file cap
        // is the upper bound). Refuse stat.size < declared as truncated.
        if (f.size > 0 && s.size < f.size) {
          truncated.push({ path: f.path, declared: f.size, actual: s.size });
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          missing.push(f.path);
        } else {
          throw err;
        }
      }
    }

    if (missing.length > 0 || truncated.length > 0) {
      const parts: string[] = [];
      if (missing.length > 0) {
        parts.push(`${missing.length} of ${manifest.length} file${manifest.length === 1 ? "" : "s"} missing`);
      }
      if (truncated.length > 0) {
        parts.push(
          `${truncated.length} truncated (declared > actual) — first: ${truncated[0]?.path} declared ${truncated[0]?.declared}B got ${truncated[0]?.actual}B`,
        );
      }
      const message = parts.join("; ");
      await pool.query(
        `UPDATE imports
           SET status = 'failed',
               size_bytes = $2,
               status_message = $3
         WHERE id = $1 AND status = 'pending'`,
        [importId, sizeBytes, message],
      );
      log.warn("code folder upload incomplete", {
        import_id: importId,
        task_id: row.task_id,
        missing_count: missing.length,
        truncated_count: truncated.length,
        manifest_count: manifest.length,
        size_bytes: sizeBytes,
      });
      return jsonResponse({
        ok: false,
        status: "failed",
        size_bytes: sizeBytes,
        missing_count: missing.length,
        truncated_count: truncated.length,
        manifest_count: manifest.length,
        // Cap the path lists so a 1000-file manifest doesn't bloat the
        // response — UI just needs a sample to surface.
        missing_paths: missing.slice(0, 32),
        truncated_paths: truncated.slice(0, 32),
      });
    }

    await pool.query(
      `UPDATE imports
         SET status = 'ready',
             size_bytes = $2,
             status_message = NULL
       WHERE id = $1 AND status = 'pending'`,
      [importId, sizeBytes],
    );

    log.info("code folder upload complete", {
      import_id: importId,
      task_id: row.task_id,
      size_bytes: sizeBytes,
    });
    return jsonResponse({ ok: true, status: "ready", size_bytes: sizeBytes });
  }

  return { uploadInit, streamUpload, uploadComplete };
}
