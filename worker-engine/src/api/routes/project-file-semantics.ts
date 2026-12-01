/**
 * Project file semantics routes — Feature 09 §2.5, §3.3.
 *
 *   GET    /api/project-files/:file_id/semantics    read current row (or null)
 *   PUT    /api/project-files/:file_id/semantics    user override
 *   DELETE /api/project-files/:file_id/semantics    clear override (heuristic
 *                                                   resolves on next read)
 *
 * `classified_by='user'` writes always win (Req 3.1, §2.5). The MCP
 * `classify_project_file` tool is gated to write only when the existing row
 * isn't user-classified; this HTTP route is the only path that sets
 * `classified_by='user'`.
 */

import {
  createProjectAccessMiddleware,
  type ProjectAccessContext,
  projectIdFromFileId,
  projectIdFromPath,
} from "@/api/middleware/project-access.ts";
import { jsonResponse } from "@/api/utils.ts";
import { upsertSemantics } from "@/consistency/consistency-helpers.ts";
import type { PgPool } from "@/db/pool.ts";
import { invalidateProjectContext } from "@/project-context/project-context-helpers.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import {
  ASSET_AUTHORITIES,
  ASSET_CLASSES,
  type AssetAuthority,
  type AssetClass,
  REUSE_POLICIES,
  type ReusePolicy,
} from "@/shared/types/consistency.ts";

const FILE_SEMANTICS_PATTERN = /^\/project-files\/([a-f0-9-]{36})\/semantics$/;
const PROJECT_CLASSIFIED_FILES_PATTERN = /^\/projects\/([a-f0-9-]{36})\/classified-files$/;

function readBody(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") throw new ValidationError("body must be a JSON object");
  return raw as Record<string, unknown>;
}

function validateClass(raw: unknown): AssetClass {
  if (typeof raw !== "string" || !(ASSET_CLASSES as readonly string[]).includes(raw)) {
    throw new ValidationError(`asset_class must be one of ${ASSET_CLASSES.join(",")}`);
  }
  return raw as AssetClass;
}
function validateAuthority(raw: unknown): AssetAuthority {
  if (typeof raw !== "string" || !(ASSET_AUTHORITIES as readonly string[]).includes(raw)) {
    throw new ValidationError(`authority must be one of ${ASSET_AUTHORITIES.join(",")}`);
  }
  return raw as AssetAuthority;
}
function validateReusePolicy(raw: unknown): ReusePolicy {
  if (typeof raw !== "string" || !(REUSE_POLICIES as readonly string[]).includes(raw)) {
    throw new ValidationError(`reuse_policy must be one of ${REUSE_POLICIES.join(",")}`);
  }
  return raw as ReusePolicy;
}

function fileIdFromPath(req: Request): string {
  const m = new URL(req.url).pathname.match(FILE_SEMANTICS_PATTERN);
  const id = m?.[1];
  if (!id) throw new NotFoundError("project_file", "");
  return id;
}

export function createProjectFileSemanticsRoutes(pool: PgPool) {
  const { withProjectAccess } = createProjectAccessMiddleware(pool);
  const projectIdResolver = projectIdFromFileId(pool, FILE_SEMANTICS_PATTERN);
  const projectIdFromClassifiedFiles = projectIdFromPath(PROJECT_CLASSIFIED_FILES_PATTERN);

  // ── GET /api/projects/:project_id/classified-files ─────────────────
  // Returns every file in the project that has a `project_file_semantics`
  // row (heuristic / agent / user) AND is currently active. Powers the
  // ConsistencyPanel "Classified assets" section so users see what the
  // resolver will inject into the next run.
  async function listClassifiedFiles(_req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const r = await pool.query<{
      file_id: string;
      file_name: string;
      folder_name: string | null;
      asset_class: string;
      authority: string;
      reuse_policy: string;
      classified_by: string;
    }>(
      `SELECT pf.id AS file_id, pf.name AS file_name, pfo.name AS folder_name,
              pfs.asset_class, pfs.authority, pfs.reuse_policy, pfs.classified_by
         FROM project_file_semantics pfs
         JOIN project_files pf ON pf.id = pfs.file_id
         LEFT JOIN project_folders pfo ON pfo.id = pf.parent_folder_id
        WHERE pf.project_id = $1
          AND pf.deleted_at IS NULL
          AND pf.upload_status = 'active'
        ORDER BY
          -- strict_reuse logos first (they fail quality gate when missed),
          -- then canonical, then everything else.
          CASE pfs.authority
            WHEN 'strict_reuse' THEN 0
            WHEN 'canonical' THEN 1
            WHEN 'reference_only' THEN 2
            WHEN 'inspiration' THEN 3
            WHEN 'deprecated' THEN 4
            WHEN 'forbidden' THEN 5
          END,
          pf.name ASC`,
      [ctx.projectId],
    );
    return jsonResponse({ files: r.rows });
  }

  // ── GET /api/project-files/:file_id/semantics ──────────────────────
  async function getSemantics(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const fileId = fileIdFromPath(req);
    const exists = await pool.query<{ id: string }>(
      `SELECT id FROM project_files
        WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL AND upload_status = 'active'`,
      [fileId, ctx.projectId],
    );
    if (!exists.rows[0]) throw new NotFoundError("project_file", fileId);
    const r = await pool.query<{
      file_id: string;
      asset_class: string;
      authority: string;
      reuse_policy: string;
      classified_by: string;
      classified_at: string;
      metadata: unknown;
      updated_at: string;
    }>(
      `SELECT file_id, asset_class, authority, reuse_policy, classified_by,
              classified_at, metadata, updated_at
         FROM project_file_semantics WHERE file_id = $1`,
      [fileId],
    );
    return jsonResponse({ semantics: r.rows[0] ?? null });
  }

  // ── PUT /api/project-files/:file_id/semantics ──────────────────────
  async function putSemantics(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const fileId = fileIdFromPath(req);
    const body = readBody(await req.json().catch(() => null));
    const assetClass = validateClass(body.asset_class);
    const authority = validateAuthority(body.authority);
    const reusePolicy = validateReusePolicy(body.reuse_policy);

    // Verify the file exists + is alive in this project. The middleware
    // already proved the file resolves to a project the caller can edit;
    // this guards against the file being soft-deleted between the
    // resolver lookup and the upsert.
    const exists = await pool.query<{ id: string }>(
      `SELECT id FROM project_files
        WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL AND upload_status = 'active'`,
      [fileId, ctx.projectId],
    );
    if (!exists.rows[0]) throw new NotFoundError("project_file", fileId);

    const row = await upsertSemantics({
      pool,
      fileId,
      assetClass,
      authority,
      reusePolicy,
      classifiedBy: "user",
    });
    if (!row) {
      // user-write should always succeed against the writeBeatsExisting
      // contract — surface as 500 rather than silently dropping.
      throw new Error("upsertSemantics returned no row for user override");
    }
    invalidateProjectContext(ctx.projectId);
    return jsonResponse({ semantics: row });
  }

  // ── DELETE /api/project-files/:file_id/semantics ───────────────────
  async function deleteSemantics(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const fileId = fileIdFromPath(req);
    const r = await pool.query<{ file_id: string }>(
      `DELETE FROM project_file_semantics
        WHERE file_id = $1
          AND file_id IN (SELECT id FROM project_files WHERE project_id = $2)
        RETURNING file_id`,
      [fileId, ctx.projectId],
    );
    invalidateProjectContext(ctx.projectId);
    if (!r.rows[0]) {
      // No row to delete — treat as already absent (idempotent DELETE).
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 204 });
  }

  return {
    getSemantics: withProjectAccess(projectIdResolver, "view")(getSemantics),
    putSemantics: withProjectAccess(projectIdResolver, "edit")(putSemantics),
    deleteSemantics: withProjectAccess(projectIdResolver, "edit")(deleteSemantics),
    listClassifiedFiles: withProjectAccess(projectIdFromClassifiedFiles, "view")(listClassifiedFiles),
  };
}
