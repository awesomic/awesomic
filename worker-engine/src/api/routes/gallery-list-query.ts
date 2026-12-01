import { normalizeGalleryTag } from "@/gallery-catalog/metadata.ts";
import { escapeLikePattern } from "@/shared/like-escape.ts";

/**
 * Public `/trends` list ordering. Extracted from the gallery route so the hot
 * route file stays a dispatcher (AGENTS.md § Large-file rule) and the sort contract has one
 * home. The wire token is shared with the UI sort control
 * (ui/src/lib/trends-sort-preference.ts `TrendsSortOption`); keep them in sync.
 * `newest` is the default so freshly-approved items surface at the top for
 * anonymous and non-admin visitors instead of sinking past the page cap.
 */
export type GallerySort = "newest" | "oldest" | "curated";

export const DEFAULT_GALLERY_SORT: GallerySort = "newest";

const GALLERY_SORT_TOKENS: readonly GallerySort[] = ["newest", "oldest", "curated"];

/**
 * ORDER BY clauses for the public list. Every clause ends in a unique-column
 * tiebreaker (`gi.id`) so OFFSET pagination is fully deterministic even when
 * many items share a `created_at` second or a `sort_order`. The strings are a
 * fixed whitelist keyed by the validated enum — never interpolated user input.
 */
/**
 * Admins arrange `sort_order` inside one category tab, so the same numbers
 * repeat across categories. A cross-category curated list (the New grid,
 * curated search) therefore groups by the category's tab position first and
 * only then applies `sort_order`, so one category's arrangement never
 * interleaves with another's. `gi.category` keeps equal positions grouped.
 */
const CATEGORY_POSITION = "(SELECT gc.position FROM gallery_categories gc WHERE gc.slug = gi.category)";

const GALLERY_SORT_ORDER_BY: Record<GallerySort, string> = {
  newest: "gi.created_at DESC, gi.id DESC",
  oldest: "gi.created_at ASC, gi.id ASC",
  curated: `${CATEGORY_POSITION} ASC NULLS LAST, gi.category ASC, gi.sort_order ASC, gi.created_at DESC, gi.id DESC`,
};

export function parseGallerySort(raw: string | null): GallerySort {
  return GALLERY_SORT_TOKENS.includes(raw as GallerySort) ? (raw as GallerySort) : DEFAULT_GALLERY_SORT;
}

export function gallerySortOrderBy(sort: GallerySort): string {
  return GALLERY_SORT_ORDER_BY[sort];
}

/** Longest search text the list accepts; longer input is cut, not rejected. */
export const GALLERY_SEARCH_MAX_CHARS = 100;
const GALLERY_DEFAULT_PAGE_SIZE = 50;
const GALLERY_MAX_PAGE_SIZE = 100;

export interface PublicGalleryFilterInput {
  category?: string | null;
  q?: string | null;
  tag?: string | null;
  /** A catalog model id; matched exactly, so an unknown id yields an empty list. */
  model?: string | null;
}

const SQL_ALIAS = /^[a-z_][a-z0-9_]*$/;

/**
 * The one rule for which Trends match a category, search text and tag.
 * Callers append `clause` (`""` or ` AND …` conditions numbered from `$1`) to
 * the list and the count query over the same alias, so the total always
 * describes the filtered set. Search reads the title, description and tags
 * only — never creator names, which stay private unless a profile is public.
 */
export function buildPublicGalleryFilter(
  alias: string,
  input: PublicGalleryFilterInput,
): { clause: string; values: unknown[] } {
  if (!SQL_ALIAS.test(alias)) throw new Error(`invalid SQL alias: ${alias}`);
  const conditions: string[] = [];
  const values: unknown[] = [];
  const param = (value: unknown) => {
    values.push(value);
    return `$${values.length}`;
  };

  const category = input.category?.trim();
  if (category) conditions.push(`${alias}.category = ${param(category)}`);

  const q = input.q?.trim().slice(0, GALLERY_SEARCH_MAX_CHARS).trim();
  if (q) {
    const pattern = param(`%${escapeLikePattern(q)}%`);
    conditions.push(
      `(${alias}.title ILIKE ${pattern} OR ${alias}.metadata->>'description' ILIKE ${pattern} OR ${alias}.tags::text ILIKE ${pattern})`,
    );
  }

  const tag = input.tag ? normalizeGalleryTag(input.tag) : "";
  if (tag) conditions.push(`${alias}.tags ? ${param(tag)}`);

  const model = input.model?.trim();
  if (model) conditions.push(`${alias}.models ? ${param(model)}`);

  return { clause: conditions.map((condition) => ` AND ${condition}`).join(""), values };
}

export function readPublicGalleryFilterInput(params: URLSearchParams): PublicGalleryFilterInput {
  return {
    category: params.get("category"),
    q: params.get("q"),
    tag: params.get("tag"),
    model: params.get("model"),
  };
}

function readInteger(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") return null;
  const value = Math.trunc(Number(raw));
  return Number.isFinite(value) ? value : null;
}

/** A count query param (`per`, `limit`) clamped to 1..max; missing or non-numeric → `fallback`. */
export function parseGalleryCount(raw: string | null, fallback: number, max: number): number {
  const value = readInteger(raw) ?? fallback;
  return Math.min(Math.max(value, 1), max);
}

/** `limit` clamps to 1..100 (default 50) and `offset` to ≥ 0, so a bad value never reaches SQL. */
export function parseGalleryPage(params: URLSearchParams): { limit: number; offset: number } {
  const limit = readInteger(params.get("limit")) ?? GALLERY_DEFAULT_PAGE_SIZE;
  const offset = readInteger(params.get("offset")) ?? 0;
  return { limit: Math.min(Math.max(limit, 1), GALLERY_MAX_PAGE_SIZE), offset: Math.max(offset, 0) };
}
