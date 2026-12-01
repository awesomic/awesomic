/**
 * POST /export/{run_id}/{format} — start or fetch a cached export.
 * GET  /export/{run_id}/{format}/file — stream the latest done export bytes.
 *
 * Cache strategy: lookup by (run_id, format, artifact_hash). Cache hits return
 * immediately with `cached: true`. Cache misses INSERT a queued row and run
 * the renderer; the DB UNIQUE constraint coalesces concurrent cross-process
 * writers, the in-memory `withExportLock` coalesces same-process callers.
 *
 * Renderers are looked up via the registry. Until a format registers a
 * renderer (commits 2–5), dispatch throws NotImplementedError → 501 here.
 */

import { existsSync } from "node:fs";
import { extname } from "node:path";
import { extractIdempotencyKey } from "@/api/middleware/idempotency.ts";
import { requireRunAccess } from "@/api/middleware/require-owner.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  decodeBigint,
  type ExportRow,
  findCachedExport,
  insertQueuedExport,
  markExportDone,
  markExportFailed,
  markExportRendering,
} from "@/export/cache.ts";
import { withExportLock } from "@/export/coalesce.ts";
import { hashArtifactDir } from "@/export/hash.ts";
import { dispatch, NotImplementedError } from "@/export/registry.ts";
// Importing the renderer barrel triggers each format's `registerRenderer(...)`
// side-effect — every commit that adds a renderer also adds a line to it.
import "@/export/renderers/index.ts";
import { resolveArtifactRoot } from "@/export/resolve.ts";
import { type ExportFormat, type ExportResponse, isExportFormat } from "@/export/types.ts";
import { isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import type { AuthContext } from "../middleware/auth.ts";
import { sandboxedResponseHeaders } from "./sandbox-csp.ts";

const log = createLogger("export-route");

/** Regex: /export/{runId}/{format}[/file] — runId is UUID, format is non-empty letter/digit/underscore. */
const PATH_RE = /^\/export\/([0-9a-f-]{36})\/([a-z0-9_]+)(\/file)?$/i;

interface PathMatch {
  runId: string;
  format: string;
  isFile: boolean;
}

function parsePath(pathname: string): PathMatch | null {
  const m = PATH_RE.exec(pathname);
  if (!m) return null;
  return {
    runId: m[1] as string,
    format: m[2] as string,
    isFile: Boolean(m[3]),
  };
}

interface RunRow {
  id: string;
  status: string;
  role: string;
  parent_run_id: string | null;
  revision_feedback: string | null;
  task_title: string | null;
  task_brief: string | null;
}

async function loadRun(pool: PgPool, runId: string): Promise<RunRow | null> {
  // Brief lives in task_messages, not on tasks (see migration 047 — tasks.brief
  // was dropped because the column drifted from task_messages 44% of the time).
  // Mirrors the canonical LEFT JOIN LATERAL in task-db.ts list()/getById().
  const result = await pool.query<RunRow>(
    `SELECT r.id, r.status, r.role, r.parent_run_id, r.revision_feedback,
            t.title AS task_title,
            fm.content AS task_brief
       FROM runs r
       JOIN tasks t ON t.id = r.task_id
       LEFT JOIN LATERAL (
         SELECT content
           FROM task_messages
          WHERE task_id = t.id AND role = 'user' AND message_type = 'text'
          ORDER BY created_at ASC
          LIMIT 1
       ) fm ON true
      WHERE r.id = $1`,
    [runId],
  );
  return result.rows[0] ?? null;
}

/**
 * Roles whose `steps` rows correspond to a render-able artifact phase.
 * status='completed' filters out skipped variants in legacy landing-page runs
 * (only the user-selected `ui_design_vN` is completed; v(N+1) etc. are skipped).
 */
const ARTIFACT_STEP_ROLES = [
  "ui_designer",
  "ui_designer_presentations",
  "ui_designer_presentations_pptx",
  "lp_designer",
  "revision_editor",
] as const;

async function loadSelectedPhases(pool: PgPool, runId: string): Promise<string[]> {
  const result = await pool.query<{ phase: string }>(
    `SELECT phase FROM steps
      WHERE run_id = $1
        AND status = 'completed'
        AND role = ANY ($2)
      ORDER BY started_at ASC NULLS LAST, phase ASC`,
    [runId, ARTIFACT_STEP_ROLES as unknown as string[]],
  );
  return result.rows.map((r) => r.phase);
}

/** Parse + validate the export options carried in the request body. Empty body → defaults. */
async function parseExportOptions(req: Request): Promise<{
  size?: "a4" | "letter";
  orientation?: "portrait" | "landscape";
  filename?: string;
}> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return {};
  }
  if (!body || typeof body !== "object") return {};
  const obj = body as Record<string, unknown>;
  const out: { size?: "a4" | "letter"; orientation?: "portrait" | "landscape"; filename?: string } = {};
  if (obj.size === "a4" || obj.size === "letter") out.size = obj.size;
  if (obj.orientation === "portrait" || obj.orientation === "landscape") out.orientation = obj.orientation;
  if (typeof obj.filename === "string" && obj.filename.length > 0 && obj.filename.length < 200) {
    out.filename = obj.filename;
  }
  return out;
}

function sanitizeFilename(stem: string): string {
  // Strip everything that's not safe for cross-platform filenames; collapse
  // whitespace; cap length so we don't produce names that break OS limits.
  const cleaned = stem
    .replace(/[<>:"|?*\\/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned || "export").slice(0, 80);
}

function buildProjectName(run: RunRow): string {
  if (run.task_title?.trim()) return sanitizeFilename(run.task_title);
  return `export-${run.id.slice(0, 8)}`;
}

/** Map an ExportRow to the wire response. */
function rowToResponse(row: ExportRow, cached: boolean): ExportResponse {
  return {
    export_id: row.id,
    status: row.status,
    format: row.format,
    download_url: row.download_url,
    size_bytes: row.size_bytes,
    expires_at: row.expires_at ? row.expires_at.toISOString() : null,
    error: row.error,
    cached,
    metadata: row.metadata,
  };
}

function buildDownloadUrl(runId: string, format: ExportFormat): string {
  return `/api/export/${runId}/${format}/file`;
}

export function createExportHandlers(pool: PgPool) {
  async function handlePost(req: Request, runId: string, format: ExportFormat, ctx: AuthContext): Promise<Response> {
    const idempotencyKey = extractIdempotencyKey(req);
    const exportOptions = await parseExportOptions(req);
    const run = await loadRun(pool, runId);
    if (!run) throw new NotFoundError("Run", runId);
    await requireRunAccess(pool, runId, ctx, "view");

    if (run.status !== "completed") {
      throw new ValidationError("Cannot export — run is not completed", {
        run_status: run.status,
      });
    }

    const root = await resolveArtifactRoot(runId);
    if (!root) {
      throw new ValidationError("Cannot export — run has no artifacts", { run_id: runId });
    }

    const artifactHash = await hashArtifactDir(root.runDir);
    if (!artifactHash) {
      throw new ValidationError("Cannot export — artifact directory is empty", { run_id: runId });
    }

    // Authoritative phase list — completed UI/revision steps only. Excludes
    // skipped variants so a 3-variant run only exports the picked one.
    const selectedPhases = await loadSelectedPhases(pool, runId);

    // 1. Cache hit fast path.
    const cached = await findCachedExport(pool, runId, format, artifactHash);
    if (cached && cached.status === "done") {
      return jsonResponse(rowToResponse(cached, true));
    }
    if (cached && (cached.status === "queued" || cached.status === "rendering")) {
      // Another caller is rendering — return current state. Frontend can poll
      // or subscribe to SSE (commit 6). Same caller in this process will share
      // the in-flight Promise via withExportLock below.
      return jsonResponse(rowToResponse(cached, false), 202);
    }

    // 2. Cache miss (no row, or previous attempt 'failed' — retry it).
    let row: ExportRow;
    if (cached) {
      // Previous attempt failed → reset to queued and retry.
      const reset = await pool.query<ExportRow>(
        `UPDATE exports SET status = 'queued', error = NULL, idempotency_key = $2
          WHERE id = $1 RETURNING *`,
        [cached.id, idempotencyKey],
      );
      row = reset.rows[0] as ExportRow;
    } else {
      try {
        row = await insertQueuedExport(pool, runId, format, artifactHash, idempotencyKey);
      } catch (err) {
        // 23505 unique_violation → another caller raced us. Re-read the row.
        const code = (err as { code?: string }).code;
        if (code === "23505") {
          const winner = await findCachedExport(pool, runId, format, artifactHash);
          if (winner) return jsonResponse(rowToResponse(winner, false), 202);
        }
        throw err;
      }
    }

    // 3. Render under in-process lock (cross-process coalesce via DB UNIQUE).
    const lockKey = `${runId}:${format}:${artifactHash}`;
    const projectName = buildProjectName(run);

    try {
      const result = await withExportLock(lockKey, async () => {
        await markExportRendering(pool, row.id);
        // Wire caller's request abort to the renderer so a client navigating
        // away mid-render stops Chromium / sidecar work instead of running
        // to TOTAL_JOB_TIMEOUT_MS. Bun.serve exposes req.signal.
        const ac = new AbortController();
        const onClientAbort = () => ac.abort();
        if (req.signal.aborted) ac.abort();
        else req.signal.addEventListener("abort", onClientAbort, { once: true });
        try {
          return await dispatch(format, {
            runId,
            artifactRoot: root.runDir,
            projectName,
            options: exportOptions,
            signal: ac.signal,
            selectedPhases,
            runContext: {
              brief: run.task_brief,
              role: run.role,
              parentRunId: run.parent_run_id,
              revisionFeedback: run.revision_feedback,
            },
          });
        } finally {
          req.signal.removeEventListener("abort", onClientAbort);
        }
      });

      const downloadUrl = buildDownloadUrl(runId, format);
      const done = await markExportDone(pool, row.id, result, downloadUrl, null);
      log.info("export rendered", {
        run_id: runId,
        format,
        size_bytes: result.sizeBytes,
        export_id: row.id,
      });
      return jsonResponse(rowToResponse(done, false));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await markExportFailed(pool, row.id, message);

      if (err instanceof NotImplementedError) {
        return jsonResponse(
          { error: "Export format not implemented yet", code: "EXPORT_NOT_IMPLEMENTED", format },
          501,
        );
      }
      // Renderers tag known recoverable failure modes with a `code` so the UI
      // can show a useful message. Anything untagged is a 500.
      const code = (err as { code?: string }).code;
      if (code === "export_too_large") {
        return jsonResponse({ error: message, code: "EXPORT_TOO_LARGE", format }, 413);
      }
      if (code === "pptx_requires_presentation") {
        return jsonResponse({ error: message, code: "PPTX_REQUIRES_PRESENTATION", format }, 422);
      }
      if (code === "pptx_sidecar_unavailable") {
        return jsonResponse(
          {
            error: "PPTX rendering service is not available — please retry shortly",
            code: "PPTX_SIDECAR_UNAVAILABLE",
            format,
          },
          503,
        );
      }
      if (code === "pptx_render_failed") {
        return jsonResponse({ error: message, code: "PPTX_RENDER_FAILED", format }, 422);
      }
      if (code === "no_html_artifact") {
        // Native-PPTX runs have only `slide.json` files — html-shaped exports
        // (zip / standalone_html / claude_code_handoff) can't operate on them.
        // Return a structured 422 instead of the opaque 500 the user would
        // otherwise see if they hit the endpoint directly.
        return jsonResponse({ error: message, code: "NO_HTML_ARTIFACT", format }, 422);
      }
      throw err;
    }
  }

  async function handleFile(req: Request, runId: string, format: ExportFormat, ctx: AuthContext): Promise<Response> {
    const run = await loadRun(pool, runId);
    if (!run) throw new NotFoundError("Run", runId);
    await requireRunAccess(pool, runId, ctx, "view");

    // Latest 'done' export for this (run, format) — across hashes — wins. The
    // frontend gets a fresh URL after each POST, so the most recent done row
    // is the one the user just produced.
    const result = await pool.query<{
      file_path: string | null;
      // BIGINT — driver returns string to preserve precision; normalize via decodeBigint.
      size_bytes: string | number | null;
      metadata: unknown;
    }>(
      `SELECT file_path, size_bytes, metadata FROM exports
        WHERE run_id = $1 AND format = $2 AND status = 'done' AND file_path IS NOT NULL
        ORDER BY updated_at DESC LIMIT 1`,
      [runId, format],
    );
    const row = result.rows[0];
    if (!row?.file_path || !existsSync(row.file_path)) {
      throw new NotFoundError("Export", `${runId}/${format}`);
    }

    const file = Bun.file(row.file_path);
    const sizeBytes = decodeBigint(row.size_bytes) ?? file.size;
    // Filename precedence:
    //   1. metadata.download_filename — set by markExportDone from the
    //      renderer's intended filename (carries handoff-style suffixes).
    //   2. <projectName>.<ext-from-disk-file> — covers cached rows from
    //      before metadata started carrying the filename hint.
    //   3. <projectName>.<ext-from-format-id> — last-ditch fallback.
    const metaRaw = row.metadata;
    const metaParsed: Record<string, unknown> =
      typeof metaRaw === "string"
        ? (() => {
            try {
              return JSON.parse(metaRaw) as Record<string, unknown>;
            } catch {
              return {};
            }
          })()
        : metaRaw && typeof metaRaw === "object"
          ? (metaRaw as Record<string, unknown>)
          : {};
    const metaFilename = metaParsed.download_filename;
    const fileExt = extname(row.file_path).slice(1).toLowerCase();
    const ext = fileExt || formatExtension(format);
    const filename =
      typeof metaFilename === "string" && metaFilename.length > 0 ? metaFilename : `${buildProjectName(run)}.${ext}`;
    const contentType = file.type || "application/octet-stream";
    return new Response(file, {
      headers: {
        "Content-Type": contentType,
        ...sandboxedResponseHeaders(contentType, req),
        "Content-Length": String(sizeBytes),
        "Content-Disposition": `attachment; filename="${filename}"`,
        // no-store: the URL is identical across renders (cache key is in the
        // DB row, not the URL), so browsers MUST re-fetch — otherwise stale
        // cached blobs hide a re-rendered export.
        "Cache-Control": "no-store",
      },
    });
  }

  return {
    /** Route entry: dispatches POST/GET based on the resolved path match. */
    async handle(req: Request, ctx: AuthContext): Promise<Response> {
      const url = new URL(req.url);
      const match = parsePath(url.pathname);
      if (!match) {
        return jsonResponse({ error: "Not Found", code: "NOT_FOUND" }, 404);
      }
      if (!isValidUUID(match.runId)) {
        throw new ValidationError("run_id must be a valid UUID", { run_id: match.runId });
      }
      if (!isExportFormat(match.format)) {
        throw new ValidationError(`Unknown export format '${match.format}'`, { format: match.format });
      }

      if (req.method === "POST" && !match.isFile) {
        return handlePost(req, match.runId, match.format, ctx);
      }
      if (req.method === "GET" && match.isFile) {
        return handleFile(req, match.runId, match.format, ctx);
      }
      return jsonResponse({ error: "Method Not Allowed", code: "METHOD_NOT_ALLOWED" }, 405);
    },
  };
}

function formatExtension(format: ExportFormat): string {
  switch (format) {
    case "zip":
      return "zip";
    case "pdf":
      return "pdf";
    case "pptx_screens":
    case "pptx_editable":
      return "pptx";
    case "standalone_html":
      return "html";
    case "claude_code_handoff":
      return "zip";
    case "canva":
      return "json";
  }
}
