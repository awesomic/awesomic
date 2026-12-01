/**
 * Trend likes and copies.
 *
 * POST   /trends/:id/like   — like a visible trend (auth); hidden and missing are the same 404
 * DELETE /trends/:id/like   — remove the caller's like (auth); works on any id, idempotent
 * GET    /me/liked-trends   — the caller's liked, still-visible trends, newest like first (auth)
 *
 * Likes are private: only their count is public, and a person's list is only
 * ever served to that person. Copies are recorded by the clone handler through
 * `recordGalleryItemCopy`, once per person, never for the author.
 */
import { publicGalleryItemVisible } from "@/api/lib/gallery-public-eligibility.ts";
import { mapPublicItemRow, publicGalleryItemSelect } from "@/api/lib/gallery-public-item-query.ts";
import { notBlockedByViewer } from "@/api/lib/user-blocks.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { isValidUUID, NotFoundError, UnauthorizedError } from "@/shared/index.ts";
import { parseGalleryPage } from "./gallery-list-query.ts";

/** The signed-in viewer behind an optional-auth request, or null when anonymous. */
export function galleryViewerId(ctx: Pick<AuthContext, "userId"> | undefined): string | null {
  return ctx?.userId ? ctx.userId : null;
}

/**
 * Headers for a response that carries a signed-in viewer's `liked_by_me`:
 * no shared cache may store it or hand it to someone else. Anonymous
 * responses get no extra headers, so they stay exactly as before.
 */
export function galleryViewerHeaders(viewerId: string | null): Record<string, string> | undefined {
  return viewerId ? { "Cache-Control": "private", Vary: "Cookie, Authorization" } : undefined;
}

/**
 * Headers for public Trends reads. Anonymous responses must not be stored by a
 * shared cache because the request may carry an optional authenticated cookie.
 */
export function galleryCacheableReadHeaders(viewerId: string | null): Record<string, string> {
  return viewerId
    ? { "Cache-Control": "private", Vary: "Cookie, Authorization" }
    : { "Cache-Control": "private, max-age=60", Vary: "Cookie, Authorization" };
}

type Queryable = Pick<PgPool, "query">;

/**
 * Record that `userId` copied a trend, inside the caller's transaction so a
 * failed copy records nothing. One row per person; the author's own copies
 * are not counted.
 */
export async function recordGalleryItemCopy(
  client: Queryable,
  copy: { itemId: string; userId: string; submittedBy: string | null },
): Promise<void> {
  if (copy.submittedBy === copy.userId) return;
  await client.query(
    `INSERT INTO gallery_item_copies (gallery_item_id, user_id) VALUES ($1, $2)
     ON CONFLICT (gallery_item_id, user_id) DO NOTHING`,
    [copy.itemId, copy.userId],
  );
}

function requireViewer(ctx: AuthContext): string {
  if (!ctx.userId) throw new UnauthorizedError("Authentication required");
  return ctx.userId;
}

export function createGalleryLikeHandlers(pool: PgPool) {
  /**
   * Likes on a trend this viewer can see; 0 for a hidden, missing, or blocked
   * creator's one, so unlike can't probe hidden counts.
   */
  async function readLikeCount(itemId: string, viewerId: string): Promise<number> {
    const result = await pool.query<{ like_count: number }>(
      `SELECT COUNT(gl.user_id)::integer AS like_count
         FROM gallery_items gi
         LEFT JOIN gallery_likes gl ON gl.gallery_item_id = gi.id
        WHERE gi.id = $1 AND ${publicGalleryItemVisible("gi")} AND ${notBlockedByViewer("gi.submitted_by", 2)}`,
      [itemId, viewerId],
    );
    return result.rows[0]?.like_count ?? 0;
  }

  /** POST /trends/:id/like */
  async function handleLikeItem(_req: Request, ctx: AuthContext, itemId: string): Promise<Response> {
    const userId = requireViewer(ctx);
    if (!isValidUUID(itemId)) throw new NotFoundError("Gallery item", itemId);
    // The visibility check and the write are one statement, so a hidden trend,
    // or one by a creator this viewer blocked, can never gain their like.
    await pool.query(
      `INSERT INTO gallery_likes (gallery_item_id, user_id)
       SELECT gi.id, $2::uuid FROM gallery_items gi
        WHERE gi.id = $1 AND ${publicGalleryItemVisible("gi")} AND ${notBlockedByViewer("gi.submitted_by", 2)}
       ON CONFLICT (gallery_item_id, user_id) DO NOTHING`,
      [itemId, userId],
    );
    const visible = await pool.query(
      `SELECT 1 FROM gallery_items gi
        WHERE gi.id = $1 AND ${publicGalleryItemVisible("gi")} AND ${notBlockedByViewer("gi.submitted_by", 2)}`,
      [itemId, userId],
    );
    if (!visible.rows[0]) throw new NotFoundError("Gallery item", itemId);
    return jsonResponse({ liked: true, like_count: await readLikeCount(itemId, userId) });
  }

  /** DELETE /trends/:id/like — unconditional, so a trend that was hidden later can still be unliked. */
  async function handleUnlikeItem(_req: Request, ctx: AuthContext, itemId: string): Promise<Response> {
    const userId = requireViewer(ctx);
    if (!isValidUUID(itemId)) return jsonResponse({ liked: false, like_count: 0 });
    await pool.query(`DELETE FROM gallery_likes WHERE gallery_item_id = $1 AND user_id = $2`, [itemId, userId]);
    return jsonResponse({ liked: false, like_count: await readLikeCount(itemId, userId) });
  }

  /** GET /me/liked-trends */
  async function handleListLikedTrends(req: Request, ctx: AuthContext): Promise<Response> {
    const userId = requireViewer(ctx);
    const { limit, offset } = parseGalleryPage(new URL(req.url).searchParams);
    const [page, count] = await Promise.all([
      pool.query(
        `${publicGalleryItemSelect(1)}
         JOIN gallery_likes my_like ON my_like.gallery_item_id = gi.id AND my_like.user_id = $1
         WHERE ${publicGalleryItemVisible("gi")} AND ${notBlockedByViewer("gi.submitted_by", 1)}
         ORDER BY my_like.created_at DESC, gi.id
         LIMIT $2 OFFSET $3`,
        [userId, limit, offset],
      ),
      pool.query<{ total: number }>(
        `SELECT COUNT(*)::integer AS total
           FROM gallery_likes my_like
           JOIN gallery_items gi ON gi.id = my_like.gallery_item_id
          WHERE my_like.user_id = $1 AND ${publicGalleryItemVisible("gi")}
            AND ${notBlockedByViewer("gi.submitted_by", 1)}`,
        [userId],
      ),
    ]);
    return jsonResponse(
      { items: page.rows.map(mapPublicItemRow), total: count.rows[0]?.total ?? 0 },
      200,
      // A personal list: never kept in any cache, a shared browser included.
      { "Cache-Control": "private, no-store", Vary: "Cookie, Authorization" },
    );
  }

  return { handleLikeItem, handleUnlikeItem, handleListLikedTrends };
}
