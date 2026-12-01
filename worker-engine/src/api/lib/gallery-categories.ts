import type { PgPool } from "@/db/pool.ts";
import { ValidationError } from "@/shared/index.ts";
import { publicGalleryMediaEligibilityExists } from "./gallery-public-eligibility.ts";

export const DEFAULT_GALLERY_CATEGORY = "landing-page";

export async function listGalleryCategories(pool: PgPool): Promise<string[]> {
  const result = await pool.query<{ slug: string }>(
    `SELECT slug
       FROM gallery_categories
      WHERE is_active = TRUE
      ORDER BY position ASC, slug ASC`,
  );
  return result.rows.map((row) => row.slug);
}

interface GalleryCategoryOption {
  slug: string;
  label: string;
  published: boolean;
}

export async function listGalleryCategoryOptions(pool: Pick<PgPool, "query">): Promise<GalleryCategoryOption[]> {
  const result = await pool.query<GalleryCategoryOption>(
    `SELECT c.slug,
            c.label,
            EXISTS (
              SELECT 1
                FROM gallery_items
               WHERE gallery_items.category = c.slug
                 AND gallery_items.is_published = TRUE
                 AND gallery_items.status = 'approved'
                 AND ${publicGalleryMediaEligibilityExists("gallery_items")}
            ) AS published
       FROM gallery_categories c
      WHERE c.is_active = TRUE
      ORDER BY c.position ASC, c.slug ASC`,
  );
  return result.rows;
}

/**
 * Validate an admin's requested tab order against the active categories:
 * a non-empty list of known active slugs with no duplicates. Returns the full
 * new order — the given slugs first, every unlisted active slug after them in
 * its current relative order.
 */
export function planGalleryCategoryOrder(raw: unknown, activeSlugs: readonly string[]): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ValidationError("List the categories in their new order", { slugs: "required" });
  }
  const given: string[] = [];
  for (const slug of raw) {
    if (typeof slug !== "string" || !activeSlugs.includes(slug)) {
      throw new ValidationError("Choose existing active categories", { slugs: "unknown" });
    }
    if (given.includes(slug)) {
      throw new ValidationError("Each category can appear only once", { slugs: "duplicate" });
    }
    given.push(slug);
  }
  return [...given, ...activeSlugs.filter((slug) => !given.includes(slug))];
}

/** Store `order` (every active slug) as tab positions 10, 20, …; inactive rows keep theirs. */
export async function saveGalleryCategoryOrder(pool: PgPool, order: readonly string[]): Promise<void> {
  await pool.query(
    `UPDATE gallery_categories c
        SET position = given.ord * 10
       FROM unnest($1::text[]) WITH ORDINALITY AS given (slug, ord)
      WHERE c.slug = given.slug`,
    [order],
  );
}

export function readGalleryCategory(raw: unknown, knownCategories: readonly string[]): string {
  if (raw === undefined) return DEFAULT_GALLERY_CATEGORY;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new ValidationError("Category is required", { category: "required" });
  }
  const category = raw.trim();
  if (!knownCategories.includes(category)) {
    throw new ValidationError("Choose an existing gallery category", { category: "unknown" });
  }
  return category;
}
