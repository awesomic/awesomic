import type { GalleryCategoryOption, GalleryItem } from "../api/gallery";

export const ALL_TRENDS_CATEGORY = "all";
export const DEFAULT_TRENDS_CATEGORY = "landing-page";

export function formatTrendCategoryLabel(category: string): string {
  const words = category.trim().replace(/[-_]+/g, " ").replace(/\s+/g, " ").toLowerCase();
  return words ? `${words.charAt(0).toUpperCase()}${words.slice(1)}` : "";
}

/**
 * A category's display label: the server taxonomy first, then a category
 * block's label (the All view loads blocks before any taxonomy), then the
 * formatted slug.
 */
export function trendCategoryLabel(
  category: string,
  options: readonly GalleryCategoryOption[],
  blocks: readonly { slug: string; label: string }[] = [],
): string {
  return (
    options.find((option) => option.slug === category)?.label ??
    blocks.find((block) => block.slug === category)?.label ??
    formatTrendCategoryLabel(category)
  );
}

export function filterTrendItems(items: readonly GalleryItem[], category: string, limit: number): GalleryItem[] {
  const matching = category === ALL_TRENDS_CATEGORY ? items : items.filter((item) => item.category.trim() === category);
  return matching.slice(0, Math.max(0, limit));
}

export function resolveTemplatePrompt(item: Pick<GalleryItem, "prompt">): string {
  return item.prompt?.trim() ?? "";
}
