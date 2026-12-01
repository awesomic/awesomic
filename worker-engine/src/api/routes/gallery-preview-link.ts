/**
 * POST /trends/:id/preview-link — a 10-minute private link to a Trend's live
 * frozen copy, for its submitter and platform admins only. Anyone else gets
 * the same 404 as a missing trend, so the route never confirms an id exists.
 *
 * The link points at the active publish when it is ready, otherwise at the
 * latest ready one (a pending submission has no active publish yet). The
 * public never gets a link: they see the cover, the motion and the file list,
 * and Remix copies the files into their own project on the server.
 */
import {
  GALLERY_PREVIEW_ARTIFACT_PREFIX,
  GALLERY_PREVIEW_TOKEN_TTL_MS,
  galleryPreviewTokenKey,
  issueGalleryPreviewToken,
} from "@/api/lib/gallery-preview-token.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { isValidUUID, NotFoundError, UnauthorizedError } from "@/shared/index.ts";

interface GalleryPreviewLinkDeps {
  pool: PgPool;
  now?: () => number;
  key?: () => Uint8Array;
}

export function createGalleryPreviewLinkHandler({
  pool,
  now = Date.now,
  key = galleryPreviewTokenKey,
}: GalleryPreviewLinkDeps) {
  return async function handleCreatePreviewLink(_req: Request, ctx: AuthContext, itemId: string): Promise<Response> {
    if (!ctx.userId) throw new UnauthorizedError("Authentication required");
    if (!isValidUUID(itemId)) throw new NotFoundError("Gallery item", itemId);

    const item = await pool.query<{ submitted_by: string | null }>(
      `SELECT submitted_by::text FROM gallery_items WHERE id = $1`,
      [itemId],
    );
    const row = item.rows[0];
    if (!row || (ctx.userRole !== "admin" && row.submitted_by !== ctx.userId)) {
      throw new NotFoundError("Gallery item", itemId);
    }

    const publish = await pool.query<{ id: string; entry_path: string }>(
      `SELECT gp.id, gp.entry_path
         FROM gallery_publishes gp
         JOIN gallery_items gi ON gi.id = gp.gallery_item_id
        WHERE gp.gallery_item_id = $1 AND gp.status = 'ready' AND gp.manifest_hash IS NOT NULL
        ORDER BY (gp.id = gi.active_publish_id) DESC, gp.seq DESC
        LIMIT 1`,
      [itemId],
    );
    const ready = publish.rows[0];
    if (!ready) throw new NotFoundError("Trend preview", itemId);

    const exp = Math.floor((now() + GALLERY_PREVIEW_TOKEN_TTL_MS) / 1000);
    const token = issueGalleryPreviewToken(key(), { itemId, publishId: ready.id, userId: ctx.userId, exp });
    const entry = ready.entry_path.split("/").map(encodeURIComponent).join("/");
    return jsonResponse(
      {
        url: `/artifacts/${GALLERY_PREVIEW_ARTIFACT_PREFIX}/${token}/${entry}`,
        expires_at: new Date(exp * 1000).toISOString(),
      },
      200,
      { "Cache-Control": "private, no-store" },
    );
  };
}
