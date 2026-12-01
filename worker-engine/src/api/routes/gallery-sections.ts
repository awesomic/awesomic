/**
 * Trends discovery reads and the admin tab order.
 *
 * GET  /trends/sections                     — category blocks for the All view (optional-auth)
 * GET  /trends/:id/similar                  — more trends like one public trend (optional-auth)
 * POST /admin/gallery/categories/reorder    — set the category tab order (admin)
 *
 * Both reads build on the shared public item projection, so a card is the same
 * here as in the flat list. The viewer id only feeds `liked_by_me`.
 */

import {
  listGalleryCategories,
  listGalleryCategoryOptions,
  planGalleryCategoryOrder,
  saveGalleryCategoryOrder,
} from "@/api/lib/gallery-categories.ts";
import { publicGalleryItemVisible } from "@/api/lib/gallery-public-eligibility.ts";
import { mapPublicItemRow, publicGalleryItemSelect } from "@/api/lib/gallery-public-item-query.ts";
import { notBlockedByViewer } from "@/api/lib/user-blocks.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse } from "@/api/utils.ts";
import { requireRealAdmin } from "@/auth/require-real-admin.ts";
import type { PgPool } from "@/db/pool.ts";
import { isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import { galleryCacheableReadHeaders, galleryViewerHeaders, galleryViewerId } from "./gallery-likes.ts";
import { parseGalleryCount } from "./gallery-list-query.ts";

const IMPERSONATION_REFUSAL = "An impersonated session cannot reorder gallery categories";

const DEFAULT_SECTION_SIZE = 6;
const MAX_SECTION_SIZE = 24;
const DEFAULT_SIMILAR_LIMIT = 6;
const MAX_SIMILAR_LIMIT = 24;

export function createGallerySectionHandlers(pool: PgPool) {
  /** GET /trends/sections?per=6 — active categories in tab order, each with its first `per` trends. */
  async function handleListSections(req: Request, ctx: AuthContext): Promise<Response> {
    const per = parseGalleryCount(new URL(req.url).searchParams.get("per"), DEFAULT_SECTION_SIZE, MAX_SECTION_SIZE);
    const viewerId = galleryViewerId(ctx);
    const [categories, items] = await Promise.all([
      pool.query<{ slug: string; label: string; total: number }>(
        `SELECT c.slug, c.label, COUNT(*)::integer AS total
           FROM gallery_categories c
           JOIN gallery_items gi ON gi.category = c.slug
          WHERE c.is_active = TRUE AND ${publicGalleryItemVisible("gi")}
            AND ${notBlockedByViewer("gi.submitted_by", 1)}
          GROUP BY c.slug, c.label, c.position
          ORDER BY c.position ASC, c.slug ASC`,
        [viewerId],
      ),
      pool.query(
        `WITH ranked AS (
           SELECT gi.id,
                  ROW_NUMBER() OVER (
                    PARTITION BY gi.category ORDER BY gi.sort_order ASC, gi.created_at DESC, gi.id ASC
                  ) AS rank_in_category
             FROM gallery_items gi
             JOIN gallery_categories c ON c.slug = gi.category AND c.is_active = TRUE
            WHERE ${publicGalleryItemVisible("gi")} AND ${notBlockedByViewer("gi.submitted_by", 1)}
         )
         ${publicGalleryItemSelect(1)}
         JOIN ranked ON ranked.id = gi.id
         WHERE ranked.rank_in_category <= $2
         ORDER BY ranked.rank_in_category ASC`,
        [viewerId, per],
      ),
    ]);

    const itemsByCategory = new Map<string, ReturnType<typeof mapPublicItemRow>[]>();
    for (const row of items.rows) {
      const item = mapPublicItemRow(row);
      const bucket = itemsByCategory.get(item.category) ?? [];
      bucket.push(item);
      itemsByCategory.set(item.category, bucket);
    }
    const sections = categories.rows.map((category) => ({
      slug: category.slug,
      label: category.label,
      total: category.total,
      items: itemsByCategory.get(category.slug) ?? [],
    }));
    return jsonResponse({ sections }, 200, galleryCacheableReadHeaders(viewerId));
  }

  /**
   * GET /trends/:id/similar?limit=6 — other public trends in the same category,
   * most shared tags first, then curated order. A hidden or missing trend is the
   * same 404, so the endpoint never confirms that an unpublished id exists.
   */
  async function handleListSimilar(req: Request, ctx: AuthContext, itemId: string): Promise<Response> {
    if (!isValidUUID(itemId)) throw new NotFoundError("Gallery item", itemId);
    const viewerId = galleryViewerId(ctx);
    // A trend by a creator this viewer blocked is the same 404 as a hidden one.
    const self = await pool.query<{ category: string; tags: unknown }>(
      `SELECT gi.category, gi.tags FROM gallery_items gi
        WHERE gi.id = $1 AND ${publicGalleryItemVisible("gi")} AND ${notBlockedByViewer("gi.submitted_by", 2)}`,
      [itemId, viewerId],
    );
    const source = self.rows[0];
    if (!source) throw new NotFoundError("Gallery item", itemId);

    const limit = parseGalleryCount(
      new URL(req.url).searchParams.get("limit"),
      DEFAULT_SIMILAR_LIMIT,
      MAX_SIMILAR_LIMIT,
    );
    const result = await pool.query(
      `${publicGalleryItemSelect(1)}
       WHERE ${publicGalleryItemVisible("gi")}
         AND ${notBlockedByViewer("gi.submitted_by", 1)}
         AND gi.category = $2
         AND gi.id <> $3
       ORDER BY (SELECT COUNT(*) FROM jsonb_array_elements_text(gi.tags) tag WHERE $4::jsonb ? tag) DESC,
                gi.sort_order ASC, gi.created_at DESC, gi.id ASC
       LIMIT $5`,
      [viewerId, source.category, itemId, JSON.stringify(source.tags ?? []), limit],
    );
    return jsonResponse({ items: result.rows.map(mapPublicItemRow) }, 200, galleryViewerHeaders(viewerId));
  }

  /**
   * POST /admin/gallery/categories/reorder {slugs} — given slugs first, the rest keep their order after.
   * Responds `{ message, category_options }`: `category_options` is the saved
   * active tab order in the same shape `GET /trends` returns, so the admin UI
   * can replace its tabs from this response without a second fetch.
   */
  async function handleReorderCategories(req: Request, ctx: AuthContext): Promise<Response> {
    requireRealAdmin(ctx, IMPERSONATION_REFUSAL);
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      throw new ValidationError("Invalid JSON body");
    }
    const slugs = body && typeof body === "object" ? (body as { slugs?: unknown }).slugs : undefined;
    const order = planGalleryCategoryOrder(slugs, await listGalleryCategories(pool));
    await saveGalleryCategoryOrder(pool, order);
    return jsonResponse({
      message: "Category order saved",
      category_options: await listGalleryCategoryOptions(pool),
    });
  }

  return { handleListSections, handleListSimilar, handleReorderCategories };
}
