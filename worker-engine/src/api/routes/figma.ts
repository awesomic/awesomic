/**
 * Figma routes — project file references.
 *
 *   POST   /api/projects/:project_id/figma-files
 *       Body: { url: string, parent_folder_id?: uuid|null }
 *       Parses the URL, calls Figma oEmbed (or REST when a Figma OAuth
 *       connection resolves), inserts a `project_files` row of kind='link'
 *       with metadata.source = 'figma'.
 *
 * Credentials come only from `resolveFigmaToken` (the project's Figma Tool
 * in Apps, then the actor's own OAuth grant). There is no team-wide PAT.
 *
 * Design choices:
 * - File reference is `kind='link'` (not a new enum value) so existing
 *   list/preview/agent paths keep working without schema changes.
 *   `metadata.source = 'figma'` is the discriminator everything keys off.
 */

import { randomUUID } from "node:crypto";
import { createProjectAccessMiddleware, type ProjectAccessContext } from "@/api/middleware/project-access.ts";
import { chooseAvailableFileName } from "@/api/routes/files.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  deleteStoredAssets,
  type FigmaAssetFormat,
  type FigmaAssetScale,
  findAnyStoredAsset,
  getStoredAsset,
} from "@/integrations/figma-asset-store.ts";
import {
  canonicalFigmaUrl,
  FigmaApiError,
  type FigmaFrameSummary,
  fetchFigmaFile,
  fetchFigmaMetadata,
  parseFigmaUrl,
} from "@/integrations/figma-client.ts";
import { resolveFigmaToken } from "@/integrations/figma-token-resolver.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import { exportFigmaImagesThroughStore } from "@/tools/mcp-figma-export-cache.ts";
import { sandboxedResponseHeaders } from "./sandbox-csp.ts";

// Exported for route-shape tests. Captures match the project_id / file_id /
// node_id_safe groups the handler reads. UUIDs must be lowercase to match
// the rest of the API surface; node ids use the URL-safe form (`1-2`).
export const FIGMA_FILES_PATH_RE = /^\/projects\/([a-f0-9-]{36})\/figma-files\/?$/;
export const FIGMA_FRAMES_PATH_RE = /^\/projects\/([a-f0-9-]{36})\/figma-files\/([a-f0-9-]{36})\/frames\/?$/;
export const FIGMA_REFRESH_PATH_RE = /^\/projects\/([a-f0-9-]{36})\/figma-files\/([a-f0-9-]{36})\/refresh\/?$/;
export const FIGMA_PREVIEW_PATH_RE =
  /^\/projects\/([a-f0-9-]{36})\/figma-files\/([a-f0-9-]{36})\/frames\/([A-Za-z0-9_-]+)\/preview\/?$/;

/** Validates ?format= / ?scale= for the preview endpoint. Pure, exported
 *  so route tests can exercise the validation surface without spinning up
 *  the worker. Returns `null` for either field when omitted (caller treats
 *  that as "autoresolve from disk"). Throws via `ValidationError`-shaped
 *  Error if a value is present but malformed. */
export function parsePreviewQueryParams(
  formatRaw: string | null,
  scaleRaw: string | null,
): { format: FigmaAssetFormat | null; scale: FigmaAssetScale | null } {
  let format: FigmaAssetFormat | null = null;
  let scale: FigmaAssetScale | null = null;
  if (formatRaw !== null) {
    if (formatRaw !== "png" && formatRaw !== "svg" && formatRaw !== "jpg" && formatRaw !== "pdf") {
      throw new ValidationError("format must be png|svg|jpg|pdf");
    }
    format = formatRaw;
  }
  if (scaleRaw !== null) {
    // Strict digit-only so "2.5" / "2abc" don't slip past parseInt's lenient
    // tail-stripping.
    if (!/^\d+$/.test(scaleRaw)) {
      throw new ValidationError("scale must be 1|2|3|4");
    }
    const n = Number.parseInt(scaleRaw, 10);
    if (n !== 1 && n !== 2 && n !== 3 && n !== 4) {
      throw new ValidationError("scale must be 1|2|3|4");
    }
    scale = n as FigmaAssetScale;
  }
  return { format, scale };
}

export function createFigmaRoutes(pool: PgPool) {
  const { withProjectAccess } = createProjectAccessMiddleware(pool);

  // ── POST /projects/:project_id/figma-files ────────────────────────
  const projectFromPath = async (req: Request): Promise<string | null> => {
    const m = new URL(req.url).pathname.match(FIGMA_FILES_PATH_RE);
    return m?.[1] ?? null;
  };

  async function addFigmaFile(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      throw new ValidationError("Invalid JSON body");
    }
    if (!body || typeof body !== "object") {
      throw new ValidationError("Request body must be a JSON object");
    }
    const obj = body as Record<string, unknown>;

    const url = typeof obj.url === "string" ? obj.url.trim() : "";
    if (!url) throw new ValidationError("url is required");
    const parts = parseFigmaUrl(url);
    if (!parts) throw new ValidationError("Not a valid Figma URL (expected figma.com/file|design|proto|board/<key>)");

    let parentFolderId: string | null = null;
    if (obj.parent_folder_id !== undefined && obj.parent_folder_id !== null) {
      if (typeof obj.parent_folder_id !== "string" || !/^[a-f0-9-]{36}$/i.test(obj.parent_folder_id)) {
        throw new ValidationError("parent_folder_id must be a uuid");
      }
      parentFolderId = obj.parent_folder_id;
      const folderCheck = await pool.query<{ project_id: string }>(
        `SELECT project_id FROM project_folders WHERE id = $1 AND deleted_at IS NULL`,
        [parentFolderId],
      );
      if (folderCheck.rows[0]?.project_id !== ctx.projectId) {
        throw new ValidationError("parent_folder_id does not belong to this project");
      }
    }

    // Dedupe by file_key — pasting the same Figma URL twice (or a /file/
    // and /design/ variant of the same key) should return the existing
    // row, not create a duplicate. Surfaces as 409 so the UI can route
    // the user to the existing card instead of showing a generic error.
    const dup = await pool.query<{ id: string; name: string }>(
      `SELECT id, name FROM project_files
        WHERE project_id = $1
          AND kind = 'link'
          AND deleted_at IS NULL
          AND metadata->>'source' = 'figma'
          AND metadata->>'file_key' = $2`,
      [ctx.projectId, parts.fileKey],
    );
    if (dup.rows[0]) {
      return jsonResponse(
        {
          error: "figma_file_already_added",
          message: `“${dup.rows[0].name}” is already in this project.`,
          existing_file_id: dup.rows[0].id,
          existing_name: dup.rows[0].name,
        },
        409,
      );
    }

    const credential = await resolveFigmaToken(pool, {
      teamId: ctx.projectTeamId,
      projectId: ctx.projectId,
      actorUserId: ctx.userId,
    });

    // 15s upper bound on the combined Figma REST + oEmbed roundtrip. Without
    // a timeout a stalled Figma response would hold the entire request thread
    // until the proxy's idleTimeout (255s) fires — long enough for users to
    // hit Add again and queue duplicate requests against an unresponsive API.
    let result: Awaited<ReturnType<typeof fetchFigmaMetadata>>;
    try {
      result = await fetchFigmaMetadata({
        url,
        fileKey: parts.fileKey,
        token: credential?.token ?? null,
        authKind: credential?.authKind,
        signal: AbortSignal.timeout(15_000),
        // Skip the 23s retry chain — for the "Add file" UX, a single 429
        // immediately falling through to oEmbed (~1.5s total) is the right
        // tradeoff. Retries belong on the agent path where mcp-figma's
        // cache + redis amortise the budget across a generation.
        maxRestAttempts: 1,
      });
    } catch (err) {
      if (err instanceof FigmaApiError) {
        // 401/403 with a credential present = Figma rejected it. Surface to
        // UI so the user can reconnect Figma in Apps.
        if (err.status === 401 || err.status === 403) {
          return jsonResponse({ error: "figma_token_invalid", message: err.message }, 502);
        }
        return jsonResponse({ error: "figma_api_error", status: err.status, message: err.message }, 502);
      }
      throw err;
    }
    if (!result) {
      return jsonResponse(
        {
          error: "figma_metadata_unavailable",
          message:
            "Could not fetch Figma metadata. Make sure the file is shared (Anyone with the link → can view) or connect Figma in Apps.",
        },
        422,
      );
    }
    const { meta, source, frames } = result;

    const fileId = randomUUID();
    const requestedName = (meta.name || "Figma file").slice(0, 240);
    const metadata = {
      source: "figma" as const,
      file_key: parts.fileKey,
      node_id: parts.nodeId,
      kind: parts.kind,
      thumbnail_url: meta.thumbnailUrl,
      frame_count: meta.frameCount,
      last_modified: meta.lastModified,
      document_version: meta.documentVersion,
      meta_source: source, // "rest" | "oembed" — for debugging
      canonical_url: canonicalFigmaUrl(parts),
      // Phase 2: frame list cached at attach time. Empty for oembed source
      // (no OAuth). Powers the Canvas frame-grid card and @mention
      // autocomplete without an extra Figma /v1/files quota slot per view.
      frames,
      // Mirror into the standard `og` shape so the existing Reference
      // preview mold (which reads metadata.og.{image,title,favicon})
      // renders Figma cards with no special-casing.
      og: {
        title: meta.name || "Figma file",
        image: meta.thumbnailUrl,
        domain: "figma.com",
        favicon: "https://static.figma.com/app/icon/1/favicon.svg",
      },
    };
    const canonicalUrl = canonicalFigmaUrl(parts);

    // Different Figma file_keys can return the same display name ("Untitled"
    // is the worst offender). The unique index on (project_id, parent_folder_id,
    // name) trips → suffix " (2)", " (3)", … like the upload path does.
    // We loop a few times in case the chosen suffix also races a concurrent
    // create with the same name.
    let inserted: { id: string; created_at: string; updated_at: string } | null = null;
    let name = requestedName;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const siblingNames = await pool.query<{ name: string }>(
        `SELECT name FROM project_files
          WHERE project_id = $1
            AND COALESCE(parent_folder_id, '00000000-0000-0000-0000-000000000000'::uuid)
              = COALESCE($2::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
            AND deleted_at IS NULL`,
        [ctx.projectId, parentFolderId],
      );
      name = chooseAvailableFileName(
        requestedName,
        siblingNames.rows.map((row) => row.name),
      );
      try {
        const insertRes = await pool.query<{ id: string; created_at: string; updated_at: string }>(
          `INSERT INTO project_files (
             id, project_id, parent_folder_id, kind, name,
             external_url, metadata, upload_status, uploaded_by
           ) VALUES ($1, $2, $3, 'link', $4, $5, $6::jsonb, 'active', $7)
           RETURNING id, created_at, updated_at`,
          [fileId, ctx.projectId, parentFolderId, name, canonicalUrl, JSON.stringify(metadata), ctx.userId || null],
        );
        inserted = insertRes.rows[0] ?? null;
        break;
      } catch (err) {
        const code = err && typeof err === "object" && "code" in err ? (err as { code: string }).code : null;
        const constraint =
          err && typeof err === "object" && "constraint" in err
            ? (err as { constraint?: string }).constraint
            : undefined;
        if (code === "23505" && constraint === "idx_project_files_unique_name") {
          // Race with another concurrent create — re-read sibling names and retry.
          continue;
        }
        if (code === "23505" && constraint === "idx_project_files_figma_file_key") {
          // Race with another concurrent add of the SAME Figma file. The
          // upfront dedup SELECT raced; the partial unique index caught it.
          // Treat as the same "already added" semantics the route uses
          // for the synchronous duplicate path above. Re-read the winning
          // row so the response can point at the actual file.
          const winner = await pool.query<{ id: string; name: string }>(
            `SELECT id, name FROM project_files
              WHERE project_id = $1
                AND kind = 'link'
                AND deleted_at IS NULL
                AND metadata->>'source' = 'figma'
                AND metadata->>'file_key' = $2
              LIMIT 1`,
            [ctx.projectId, parts.fileKey],
          );
          const winnerRow = winner.rows[0];
          return jsonResponse(
            {
              error: "figma_file_already_added",
              message: winnerRow ? `“${winnerRow.name}” is already in this project.` : "Already in this project.",
              existing_file_id: winnerRow?.id ?? null,
              existing_name: winnerRow?.name ?? null,
            },
            409,
          );
        }
        throw err;
      }
    }
    if (!inserted) {
      return jsonResponse(
        { error: "name_conflict", message: "Couldn't find a unique name for this Figma file after 10 attempts." },
        409,
      );
    }

    // Auto-classify as a strict-reuse canonical asset. The dominant user
    // intent for attaching a Figma file is "use my logo / my screen mockups
    // verbatim in the generation" — not "draw inspiration and invent new
    // imagery". The earlier `reference_only` default contradicted the
    // ui_designer Phase-0 prompt (which orders figma_export_frame + embed)
    // and made the agent emit AI-generated lookalikes instead. See
    // figma-deep-fixes.md for the trace + user report.
    // `classified_by='heuristic'` so a manual override via classify_project_file
    // still wins (mirrors folder-heuristic behaviour).
    await pool.query(
      `INSERT INTO project_file_semantics (file_id, asset_class, authority, reuse_policy, classified_by)
       VALUES ($1, 'figma', 'canonical', 'strict_reuse', 'heuristic')
       ON CONFLICT (file_id) DO NOTHING`,
      [fileId],
    );

    // Eager-fetch per-frame previews so the canvas tiles show real thumbnails
    // on attach instead of a "No preview cached" placeholder. One /v1/images
    // call covers every top-level frame; bytes land in the disk store keyed
    // by (file_key, node_id, format, scale) and the preview endpoint serves
    // them via withProjectAccess. Fail-soft: a 429 or network blip leaves
    // tiles in the placeholder state — the agent will rehydrate on first
    // generation via figma_export_frame. Synchronous so the user sees
    // populated previews in the response; cap at 30s + 100 frames to keep
    // latency bounded.
    if (source === "rest" && credential && frames.length > 0) {
      try {
        const previewFrames = frames.slice(0, 100);
        await exportFigmaImagesThroughStore({
          fileKey: parts.fileKey,
          nodeIds: previewFrames.map((f) => f.id),
          format: "png",
          scale: 1,
          token: credential.token,
          authKind: credential.authKind,
        });
      } catch (err) {
        console.warn(`[figma] eager preview fetch failed for ${parts.fileKey}: ${(err as Error).message}`);
      }
    }

    return jsonResponse(
      {
        file: {
          id: inserted.id,
          project_id: ctx.projectId,
          parent_folder_id: parentFolderId,
          kind: "link" as const,
          name,
          external_url: canonicalUrl,
          metadata,
          upload_status: "active" as const,
          uploaded_by: ctx.userId || null,
          created_at: inserted.created_at,
          updated_at: inserted.updated_at,
        },
        figma: {
          source,
          frame_count: meta.frameCount,
          thumbnail_url: meta.thumbnailUrl,
        },
      },
      201,
    );
  }

  // ── GET /projects/:project_id/figma-files/:file_id/frames ─────────
  //
  // Returns the cached frame list for a Figma project_files row. Frames
  // are populated at attach time (POST handler above) — this endpoint
  // lazy-rehydrates from Figma only for legacy rows attached before the
  // frames cache existed, or when an admin manually cleared them.
  const projectFromFramesPath = async (req: Request): Promise<string | null> => {
    const m = new URL(req.url).pathname.match(/^\/projects\/([a-f0-9-]{36})\/figma-files\/([a-f0-9-]{36})\/frames\/?$/);
    return m?.[1] ?? null;
  };

  async function listFigmaFrames(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const m = new URL(req.url).pathname.match(/^\/projects\/([a-f0-9-]{36})\/figma-files\/([a-f0-9-]{36})\/frames\/?$/);
    const fileId = m?.[2] ?? null;
    if (!fileId) throw new ValidationError("file_id is required in the path");

    const row = await pool.query<{ metadata: unknown; deleted_at: Date | null }>(
      `SELECT metadata, deleted_at FROM project_files
        WHERE id = $1
          AND project_id = $2
          AND kind = 'link'
          AND metadata->>'source' = 'figma'`,
      [fileId, ctx.projectId],
    );
    if (!row.rows[0] || row.rows[0].deleted_at) {
      throw new NotFoundError("figma_file", fileId);
    }
    const rawMeta = row.rows[0].metadata;
    const md = (typeof rawMeta === "string" ? JSON.parse(rawMeta) : rawMeta) as Record<string, unknown>;
    const cachedFrames = Array.isArray(md.frames) ? (md.frames as FigmaFrameSummary[]) : [];
    const fileKey = typeof md.file_key === "string" ? md.file_key : null;

    if (cachedFrames.length > 0 || !fileKey) {
      return jsonResponse({ frames: cachedFrames, source: "cache" });
    }

    // Lazy rehydrate: no Figma connection → return empty, no error (oembed-attached file).
    const credential = await resolveFigmaToken(pool, {
      teamId: ctx.projectTeamId,
      projectId: ctx.projectId,
      actorUserId: ctx.userId,
    });
    if (!credential) return jsonResponse({ frames: [], source: "cache" });

    try {
      const fresh = await fetchFigmaFile({
        fileKey,
        pat: credential.token,
        authKind: credential.authKind,
        signal: AbortSignal.timeout(15_000),
        maxAttempts: 1,
      });
      const updated = { ...md, frames: fresh.frames };
      await pool.query(`UPDATE project_files SET metadata = $2, updated_at = now() WHERE id = $1`, [
        fileId,
        JSON.stringify(updated),
      ]);
      return jsonResponse({ frames: fresh.frames, source: "fresh" });
    } catch (err) {
      if (err instanceof FigmaApiError) {
        return jsonResponse({ error: "figma_api_error", status: err.status, message: err.message, frames: [] }, 502);
      }
      throw err;
    }
  }

  // ── POST /projects/:project_id/figma-files/:file_id/refresh ───────
  //
  // Force-rehydrate frames from Figma and drop cached asset bytes from disk.
  // Costs 1 /v1/files quota slot per call. UI surfaces this from the
  // Figma card header (Phase 3).
  const projectFromRefreshPath = async (req: Request): Promise<string | null> => {
    const m = new URL(req.url).pathname.match(
      /^\/projects\/([a-f0-9-]{36})\/figma-files\/([a-f0-9-]{36})\/refresh\/?$/,
    );
    return m?.[1] ?? null;
  };

  async function refreshFigmaFile(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const m = new URL(req.url).pathname.match(
      /^\/projects\/([a-f0-9-]{36})\/figma-files\/([a-f0-9-]{36})\/refresh\/?$/,
    );
    const fileId = m?.[2] ?? null;
    if (!fileId) throw new ValidationError("file_id is required in the path");

    const row = await pool.query<{ metadata: unknown; deleted_at: Date | null }>(
      `SELECT metadata, deleted_at FROM project_files
        WHERE id = $1
          AND project_id = $2
          AND kind = 'link'
          AND metadata->>'source' = 'figma'`,
      [fileId, ctx.projectId],
    );
    if (!row.rows[0] || row.rows[0].deleted_at) {
      throw new NotFoundError("figma_file", fileId);
    }
    const rawMeta = row.rows[0].metadata;
    const md = (typeof rawMeta === "string" ? JSON.parse(rawMeta) : rawMeta) as Record<string, unknown>;
    const fileKey = typeof md.file_key === "string" ? md.file_key : null;
    if (!fileKey) throw new ValidationError("file is missing file_key in metadata");

    const credential = await resolveFigmaToken(pool, {
      teamId: ctx.projectTeamId,
      projectId: ctx.projectId,
      actorUserId: ctx.userId,
    });
    if (!credential) {
      return jsonResponse(
        { error: "figma_token_missing", message: "Cannot refresh without Figma connected in Apps." },
        503,
      );
    }

    try {
      const fresh = await fetchFigmaFile({
        fileKey,
        pat: credential.token,
        authKind: credential.authKind,
        signal: AbortSignal.timeout(15_000),
        maxAttempts: 1,
      });
      const updated = {
        ...md,
        frames: fresh.frames,
        frame_count: fresh.meta.frameCount,
        thumbnail_url: fresh.meta.thumbnailUrl,
        last_modified: fresh.meta.lastModified,
        document_version: fresh.meta.documentVersion,
      };
      await pool.query(`UPDATE project_files SET metadata = $2, updated_at = now() WHERE id = $1`, [
        fileId,
        JSON.stringify(updated),
      ]);
      const removed = await deleteStoredAssets(fileKey).catch(() => 0);
      return jsonResponse({ frames: fresh.frames, assets_cleared: removed, source: "fresh" });
    } catch (err) {
      if (err instanceof FigmaApiError) {
        return jsonResponse({ error: "figma_api_error", status: err.status, message: err.message }, 502);
      }
      throw err;
    }
  }

  // ── GET /projects/:project_id/figma-files/:file_id/frames/:node_id/preview ──
  //
  // Streams bytes from the on-disk asset store as <img src>-able content.
  // Phase 1 disk cache already holds frame exports keyed by (file_key, node_id,
  // format, scale); this endpoint just resolves the project_files row to a
  // file_key and serves the matching file. 404 if not yet exported (UI falls
  // back to a placeholder — no auto-export to avoid Figma quota burn).
  //
  // Node IDs in the URL use the safe form ('1-2', not '1:2') so they don't
  // need URL-encoding. Disk filenames already use that form (see safeNodeId
  // in figma-asset-store.ts), and getStoredAsset is idempotent under the
  // safe-replacement, so we pass it through unchanged.
  const projectFromPreviewPath = async (req: Request): Promise<string | null> => {
    const m = new URL(req.url).pathname.match(FIGMA_PREVIEW_PATH_RE);
    return m?.[1] ?? null;
  };

  const ASSET_CONTENT_TYPE: Record<string, string> = {
    svg: "image/svg+xml",
    png: "image/png",
    jpg: "image/jpeg",
    pdf: "application/pdf",
  };

  async function getFramePreview(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const m = new URL(req.url).pathname.match(FIGMA_PREVIEW_PATH_RE);
    const fileId = m?.[2] ?? null;
    const nodeIdSafe = m?.[3] ?? null;
    if (!fileId || !nodeIdSafe) throw new ValidationError("file_id and node_id required in path");

    const params = new URL(req.url).searchParams;
    const { format, scale } = parsePreviewQueryParams(params.get("format"), params.get("scale"));

    const row = await pool.query<{ metadata: unknown; deleted_at: Date | null }>(
      `SELECT metadata, deleted_at FROM project_files
        WHERE id = $1
          AND project_id = $2
          AND kind = 'link'
          AND metadata->>'source' = 'figma'`,
      [fileId, ctx.projectId],
    );
    if (!row.rows[0] || row.rows[0].deleted_at) {
      throw new NotFoundError("figma_file", fileId);
    }
    const md = (
      typeof row.rows[0].metadata === "string" ? JSON.parse(row.rows[0].metadata) : row.rows[0].metadata
    ) as Record<string, unknown>;
    const fileKey = typeof md.file_key === "string" ? md.file_key : null;
    if (!fileKey) throw new NotFoundError("figma_file_key", fileId);

    // Both query params present → exact lookup. Otherwise autoresolve to the
    // first cached asset for this node (UI rarely knows which scale/format
    // the agent cached during a generation).
    const asset =
      format !== null && scale !== null
        ? await getStoredAsset(fileKey, nodeIdSafe, format, scale)
        : await findAnyStoredAsset(fileKey, nodeIdSafe);
    if (!asset) {
      return jsonResponse({ error: "asset_not_cached", message: "Preview not yet generated for this frame" }, 404);
    }

    const contentType = ASSET_CONTENT_TYPE[asset.ext] ?? "application/octet-stream";
    return new Response(new Uint8Array(asset.bytes), {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "private, max-age=86400, immutable",
        ...sandboxedResponseHeaders(contentType, req),
      },
    });
  }

  // withProjectAccess needs "edit" so viewers can't drop new files into
  // someone else's project. Mirrors the upload path.
  const wrappedAddFigmaFile = withProjectAccess(projectFromPath, "edit")(addFigmaFile);
  // Read-only frame listing — "view" is enough.
  const wrappedListFigmaFrames = withProjectAccess(projectFromFramesPath, "view")(listFigmaFrames);
  // Refresh mutates metadata + clears disk store → "edit".
  const wrappedRefreshFigmaFile = withProjectAccess(projectFromRefreshPath, "edit")(refreshFigmaFile);
  // Frame preview is read-only — "view" is enough.
  const wrappedGetFramePreview = withProjectAccess(projectFromPreviewPath, "view")(getFramePreview);

  return {
    addFigmaFile: wrappedAddFigmaFile,
    listFigmaFrames: wrappedListFigmaFrames,
    refreshFigmaFile: wrappedRefreshFigmaFile,
    getFramePreview: wrappedGetFramePreview,
  };
}
