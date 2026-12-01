import { galleryFileKind } from "@/api/lib/gallery-file-kind.ts";
import { publicGalleryMediaEligibilityExists } from "@/api/lib/gallery-public-eligibility.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse } from "@/api/utils.ts";
import { requireRealAdmin } from "@/auth/require-real-admin.ts";
import type { PgPool } from "@/db/pool.ts";
import { ForbiddenError, NotFoundError } from "@/shared/index.ts";

const IMPERSONATION_REFUSAL = "An impersonated session cannot read gallery files";

const MAX_FILES = 500;

/**
 * The file list of a trend's frozen copy: what Remix copies, by name, type and
 * size. Never bytes, URLs, hashes or storage keys — the list is public by
 * design and leads nowhere on its own.
 */
export function createGalleryFilesHandlers(pool: PgPool) {
  /**
   * `latestReady` is the managed views' fallback, the same one the private
   * preview link uses: a pending submission has no active publish yet, so its
   * owner and admins see the newest ready copy (the one approval would make
   * live). The public list reads the active copy only.
   */
  async function listFiles(accessSql: string, accessParams: unknown[], latestReady: boolean): Promise<Response> {
    const itemResult = await pool.query<{ id: string; publish_id: string | null; entry_path: string | null }>(
      `SELECT gi.id, gp.id AS publish_id, gp.entry_path
         FROM gallery_items gi
         LEFT JOIN LATERAL (
           SELECT p.id, p.entry_path
             FROM gallery_publishes p
            WHERE p.gallery_item_id = gi.id
              AND p.status = 'ready' AND p.manifest_hash IS NOT NULL
              AND (p.id = gi.active_publish_id OR ${latestReady ? "TRUE" : "FALSE"})
            ORDER BY (p.id = gi.active_publish_id) DESC, p.seq DESC
            LIMIT 1
         ) gp ON TRUE
        WHERE ${accessSql}`,
      accessParams,
    );
    const item = itemResult.rows[0];
    if (!item) throw new NotFoundError("Gallery item", String(accessParams[0]));
    if (!item.publish_id) {
      return jsonResponse({ files: [], truncated: false, total_bytes: 0, entry_path: null });
    }
    const filesResult = await pool.query<{
      relative_path: string;
      size_bytes: string | number;
      mime_type: string | null;
      total_files: string | number;
      total_bytes: string | number;
    }>(
      `SELECT relative_path, size_bytes, mime_type,
              COUNT(*) OVER () AS total_files, SUM(size_bytes) OVER () AS total_bytes
         FROM gallery_publish_files
        WHERE gallery_publish_id = $1
        ORDER BY relative_path
        LIMIT ${MAX_FILES}`,
      [item.publish_id],
    );
    const first = filesResult.rows[0];
    return jsonResponse({
      files: filesResult.rows.map((row) => ({
        path: row.relative_path,
        size: Number(row.size_bytes),
        mime: row.mime_type,
        kind: galleryFileKind(row.relative_path, row.mime_type),
      })),
      truncated: first ? Number(first.total_files) > MAX_FILES : false,
      // Every file of the copy, the ones past the cap included.
      total_bytes: first ? Number(first.total_bytes) : 0,
      entry_path: item.entry_path,
    });
  }

  /** GET /trends/:id/files — names, kinds and sizes of a public item's frozen copy. */
  function handleListPublishedFiles(_req: Request, itemId: string): Promise<Response> {
    return listFiles(
      `gi.id = $1 AND gi.is_published = TRUE AND gi.status = 'approved' AND ${publicGalleryMediaEligibilityExists("gi")}`,
      [itemId],
      false,
    );
  }

  /** GET /me/submissions/:id/files — the owner's view, any review state. */
  function handleListMyFiles(_req: Request, ctx: AuthContext, itemId: string): Promise<Response> {
    if (!ctx.userId) throw new ForbiddenError("Authentication required");
    return listFiles("gi.id = $1 AND gi.submitted_by = $2", [itemId, ctx.userId], true);
  }

  /** GET /admin/gallery/:id/files — admin review of any submission state. */
  function handleListAdminFiles(_req: Request, ctx: AuthContext, itemId: string): Promise<Response> {
    requireRealAdmin(ctx, IMPERSONATION_REFUSAL);
    return listFiles("gi.id = $1", [itemId], true);
  }

  return { handleListPublishedFiles, handleListMyFiles, handleListAdminFiles };
}
