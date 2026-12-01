/**
 * Imports CRUD routes — Feature 08, spec §3.2.
 *
 *   GET    /api/imports?task_id=…   — list imports for a task (newest first)
 *   POST   /api/imports             — create an import row
 *   DELETE /api/imports/:id         — delete an import + its blob storage
 *
 * Access: listing needs view access to the task (`requireTaskViewer`);
 * creating and deleting need edit access (`requireTaskOwnerOrAdmin`).
 *
 * DELETE strategy (decision 3A — plan §2.6, §9): the route synchronously
 * removes any blob storage at `artifacts/_imports/{id}/` BEFORE the DB
 * delete so we can never leave orphan blobs visible to a cascade sweep.
 * Failures during fs cleanup do not block the DB delete — orphan blobs
 * are recoverable, but a stuck DB row blocks the user.
 */

import { rm } from "node:fs/promises";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import { requireTaskOwnerOrAdmin, requireTaskViewer } from "@/api/middleware/require-owner.ts";
import { isReservedIp } from "@/api/routes/links.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { classifyFileForUpload, describeRejectReason } from "@/imports/file-type-policy.ts";
import { ARTIFACT_PATHS } from "@/shared/artifact-paths.ts";
import { ForbiddenError, isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import type { ImportStatus, ImportType } from "@/shared/types/imports.ts";
import type { AuthContext } from "../middleware/auth.ts";

const log = createLogger("imports-route");

const IMPORTS_ROOT = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR, ARTIFACT_PATHS.IMPORTS_DIR);

const VALID_TYPES = new Set([
  "figma",
  "github",
  "web_grab",
  "file_folder",
  "skill",
  "design_system",
  "project",
] as const);

// Re-export the canonical type so existing call-sites keep their import path.
export type { ImportType } from "@/shared/types/imports.ts";

/**
 * Whether POST /imports for a given type kicks off async server-side work
 * before the chip can flip to `ready`. Kept as a named seam — Fix-D
 * commit 20 dropped web_grab's pipeline (URL is captured at run start by
 * the researcher's MANDATORY FIRST ACTION), file_folder uploads come in
 * via a separate `/uploads/imports/:id/*` route, and pointer imports are
 * ready at attach time. After Fix-D, no current type returns `true` here.
 */
export function requiresPipeline(type: ImportType): boolean {
  void type;
  return false;
}

export interface ImportRow {
  id: string;
  task_id: string;
  type: ImportType;
  label: string;
  payload: Record<string, unknown>;
  size_bytes: number;
  status: ImportStatus;
  status_message: string | null;
  created_at: string;
}

interface DbImportRow {
  id: string;
  task_id: string;
  type: ImportType;
  label: string;
  payload: unknown;
  size_bytes: string | number;
  status: ImportStatus;
  status_message: string | null;
  created_at: Date;
}

/** Coerce a DB row into the wire shape (BIGINT → number, JSONB unwrap, ISO timestamp). */
function rowToWire(row: DbImportRow): ImportRow {
  // AGENTS.md § Conditional gotchas: Bun.sql / pg may return JSONB as string or object.
  const payload = typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload;
  return {
    id: row.id,
    task_id: row.task_id,
    type: row.type,
    label: row.label,
    payload: (payload ?? {}) as Record<string, unknown>,
    size_bytes: typeof row.size_bytes === "string" ? Number(row.size_bytes) : row.size_bytes,
    status: row.status,
    status_message: row.status_message,
    created_at: row.created_at.toISOString(),
  };
}

/** Parse the POST body into a validated insert payload. Throws ValidationError on shape errors. */
export function parseCreateImportBody(raw: unknown): {
  taskId: string;
  type: ImportType;
  label: string;
  payload: Record<string, unknown>;
  sizeBytes: number;
} {
  if (!raw || typeof raw !== "object") {
    throw new ValidationError("body must be a JSON object");
  }
  const body = raw as Record<string, unknown>;

  const taskId = body.task_id;
  if (typeof taskId !== "string" || !isValidUUID(taskId)) {
    throw new ValidationError("task_id must be a UUID");
  }

  const type = body.type;
  if (typeof type !== "string" || !VALID_TYPES.has(type as ImportType)) {
    throw new ValidationError(
      "type must be one of: figma, github, web_grab, file_folder, skill, design_system, project",
    );
  }

  const label = body.label;
  if (typeof label !== "string" || !label.trim()) {
    throw new ValidationError("label must be a non-empty string");
  }
  if (label.length > 200) {
    throw new ValidationError("label must be ≤200 characters");
  }

  const payloadRaw = body.payload;
  if (!payloadRaw || typeof payloadRaw !== "object" || Array.isArray(payloadRaw)) {
    throw new ValidationError("payload must be a JSON object");
  }
  const payload = payloadRaw as Record<string, unknown>;

  // Codex review #351 medium-severity finding — validate web_grab URL at the
  // API boundary. The URL is later embedded into the researcher's MANDATORY
  // FIRST ACTION block (web-grab-urls.ts:extractWebGrabImportUrls) and fed
  // to mcp-browser.browse_url. The browser MCP enforces SSRF guards on the
  // final tool call, but normalising / validating here gives defence in
  // depth and a clearer 400 to the caller.
  const validatedPayload = type === "web_grab" ? validateWebGrabPayload(payload) : payload;

  const sizeBytesRaw = body.size_bytes ?? 0;
  if (typeof sizeBytesRaw !== "number" || !Number.isFinite(sizeBytesRaw) || sizeBytesRaw < 0) {
    throw new ValidationError("size_bytes must be a non-negative number");
  }

  return {
    taskId,
    type: type as ImportType,
    label: label.trim(),
    payload: validatedPayload,
    sizeBytes: Math.floor(sizeBytesRaw),
  };
}

/**
 * Validate a `web_grab` payload at the API boundary.
 *
 * Required shape: `{ captured_url: string }` with an https URL pointing
 * at a public host. Refuses:
 *   - Missing / non-string `captured_url`
 *   - Anything other than `https:` (mirrors `tools/browser-utils.ts:validateUrl`
 *     which the runtime crawler enforces; accepting `http:` here would
 *     create rows that succeed at POST time and silently fail at run
 *     start. Codex review #2 informational #2.)
 *   - SSRF-prone hostnames (localhost, link-local, RFC1918, metadata IMDS)
 *
 * Returns the payload with `captured_url` normalised through `URL.toString()`.
 */
function validateWebGrabPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const captured = payload.captured_url;
  if (typeof captured !== "string" || captured.trim().length === 0) {
    throw new ValidationError("web_grab payload must include captured_url (non-empty string)");
  }
  let parsed: URL;
  try {
    parsed = new URL(captured.trim());
  } catch {
    throw new ValidationError("web_grab captured_url is not a valid URL");
  }
  if (parsed.protocol !== "https:") {
    throw new ValidationError(`web_grab captured_url must use https — got ${parsed.protocol}`);
  }
  const rawHost = parsed.hostname.toLowerCase();
  // Bun and Node both KEEP the brackets in URL.hostname for IPv6 literals
  // (`https://[::1]/`.hostname → `[::1]`). The shared classifier handles
  // bracket-stripping; pass the raw host through.
  if (rawHost === "localhost") {
    throw new ValidationError(`web_grab captured_url host '${rawHost}' is blocked`);
  }
  // Reuse the comprehensive reserved-IP classifier from links.ts so the two
  // routes can't drift in coverage. Covers IPv4 (loopback / RFC1918 /
  // link-local / CGNAT / multicast / broadcast / reserved), IPv6 (loopback
  // / unspecified / ULA / link-local / multicast), and IPv4-mapped IPv6
  // including the compressed hex form Bun/Node emits (`::ffff:7f00:1`).
  // Codex review #12 (initial framing was wrong about bracket-stripping
  // but identified real gaps for IPv4-mapped, link-local, unique-local,
  // CGNAT, and multicast — all closed by this classifier).
  const family = isIP(rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost);
  if (family && isReservedIp(rawHost)) {
    throw new ValidationError(`web_grab captured_url host '${rawHost}' is blocked (reserved/private IP)`);
  }
  // Hostname-literal blocks (cloud metadata IMDS endpoint that DNS-resolves
  // to a routeable-looking IP — string-check is the cheap defence; the
  // browser MCP enforces the resolved-IP check at fetch time).
  if (rawHost === "metadata.google.internal") {
    throw new ValidationError(`web_grab captured_url host '${rawHost}' is blocked`);
  }
  return { ...payload, captured_url: parsed.toString() };
}

/** Resolve the on-disk blob directory for an import id. Validated to live under IMPORTS_ROOT. */
export function resolveImportBlobDir(importId: string): string {
  if (!isValidUUID(importId)) {
    throw new ValidationError("import id must be a UUID");
  }
  const candidate = resolve(join(IMPORTS_ROOT, importId));
  // Defence-in-depth: even though id is UUID-validated, ensure the resolved
  // path stays inside IMPORTS_ROOT (no traversal possible from a UUID).
  if (!candidate.startsWith(`${IMPORTS_ROOT}`)) {
    throw new ForbiddenError("invalid import path");
  }
  return candidate;
}

export function createImportsHandlers(pool: PgPool) {
  // ── GET /imports?task_id=…
  async function listImports(req: Request, ctx: AuthContext): Promise<Response> {
    const taskId = new URL(req.url).searchParams.get("task_id");
    if (!taskId || !isValidUUID(taskId)) {
      throw new ValidationError("task_id query param must be a UUID");
    }
    await requireTaskViewer(pool, taskId, ctx);

    const result = await pool.query<DbImportRow>(
      `SELECT id, task_id, type, label, payload, size_bytes, status, status_message, created_at
       FROM imports
       WHERE task_id = $1
       ORDER BY created_at DESC`,
      [taskId],
    );
    return jsonResponse({ imports: result.rows.map(rowToWire) });
  }

  // ── POST /imports
  async function createImport(req: Request, ctx: AuthContext): Promise<Response> {
    const body = await req.json().catch(() => null);
    const { taskId, type, label, payload, sizeBytes } = parseCreateImportBody(body);

    // Owner check up front: returns 403/404 before we touch the imports table
    // so a non-existent task_id surfaces 404 not 500. The CHECK constraint
    // and FK in migration 062 are belt-and-braces, not the primary guard.
    await requireTaskOwnerOrAdmin(pool, taskId, ctx);

    // Strict validation for file_folder manifests — refuse the POST before
    // we create a pending row that would only fail at PUT time. Three checks:
    //
    // 1. Entry shape — every element must be an object with a string `path`.
    //    Non-object entries would otherwise throw a 500 inside the path
    //    accessor below.
    //
    // 2. Path shape — reject traversal (`..`), absolute paths, NUL bytes,
    //    CR/LF (label injection), `.` segments, double-slashes (non-canonical),
    //    and duplicate canonical paths. PUT also runs the authoritative
    //    `resolveImportFilePath` guard but failing earlier means a `pending`
    //    row with garbage paths never gets persisted (Codex review #10
    //    informational #3, plus follow-up #11 LOW).
    //
    // 3. File-type allowlist — same allowlist enforced at the PUT boundary
    //    (defence in depth).
    if (type === "file_folder") {
      const files = (payload as { files?: unknown }).files;
      if (Array.isArray(files)) {
        const seenPaths = new Set<string>();
        for (const f of files) {
          if (!f || typeof f !== "object" || Array.isArray(f)) {
            throw new ValidationError("manifest entries must be objects with a `path` string");
          }
          const path = (f as { path?: unknown }).path;
          if (typeof path !== "string") {
            throw new ValidationError("manifest entry missing `path` string");
          }
          if (
            path.length === 0 ||
            path.includes("\0") ||
            /[\r\n]/.test(path) ||
            path.startsWith("/") ||
            path.includes("//") ||
            path.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
          ) {
            throw new ValidationError(`invalid manifest path: ${JSON.stringify(path)}`);
          }
          if (seenPaths.has(path)) {
            throw new ValidationError(`duplicate manifest path: ${JSON.stringify(path)}`);
          }
          seenPaths.add(path);
          const classification = classifyFileForUpload(path);
          if (!classification.ok) {
            throw new ValidationError(
              `unsupported_file_type: ${describeRejectReason(classification.reason, classification.ext)} (path: ${path})`,
            );
          }
        }
      }
    }

    // Code folder uploads are async — the client opts into the byte-upload
    // flow (3-phase under /uploads/imports/:id) which transitions the row
    // pending → ready when bytes land. Other types are inherently ready at
    // attach time: web_grab carries only the URL (the researcher's
    // MANDATORY FIRST ACTION calls browse_url at run start, see Fix-D
    // commit 20), project is a pointer to another project, etc.
    const initialStatus: ImportStatus = type === "file_folder" ? "pending" : "ready";

    const result = await pool.query<DbImportRow>(
      `INSERT INTO imports (task_id, type, label, payload, size_bytes, status)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6)
       RETURNING id, task_id, type, label, payload, size_bytes, status, status_message, created_at`,
      [taskId, type, label, JSON.stringify(payload), sizeBytes, initialStatus],
    );
    const row = result.rows[0];
    if (!row) {
      throw new ValidationError("failed to create import");
    }
    const wire = rowToWire(row);

    return jsonResponse({ import: wire }, 201);
  }

  // ── DELETE /imports/:id
  async function deleteImport(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/imports\/([a-f0-9-]{36})$/);
    const importId = m?.[1];
    if (!importId) {
      throw new NotFoundError("Import", "");
    }

    const lookup = await pool.query<{ task_id: string }>(`SELECT task_id FROM imports WHERE id = $1`, [importId]);
    const row = lookup.rows[0];
    if (!row) throw new NotFoundError("Import", importId);

    await requireTaskOwnerOrAdmin(pool, row.task_id, ctx);

    // Decision 3A: synchronous blob cleanup. We do it BEFORE the DB delete so
    // a fs failure can be retried (the row still exists, the user can retry
    // delete). Once the row is gone we have no way to find the orphan blob.
    const blobDir = resolveImportBlobDir(importId);
    try {
      await rm(blobDir, { recursive: true, force: true });
    } catch (err) {
      log.warn("failed to remove import blob dir; continuing with DB delete", {
        import_id: importId,
        blob_dir: blobDir,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    await pool.query(`DELETE FROM imports WHERE id = $1`, [importId]);
    return new Response(null, { status: 204 });
  }

  return { listImports, createImport, deleteImport };
}
