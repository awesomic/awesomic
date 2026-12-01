/**
 * cmdk filter for the site source-file picker: a plain case-insensitive
 * "contains" on the item's keywords (its file path), like the pages search
 * beside it. cmdk's default fuzzy score also matches each item's `value` (a
 * file id there) and scatters "page-55" across every name holding a 5 and a 5.
 */
export function matchSourceFileKeywords(_value: string, search: string, keywords?: string[]): number {
  const needle = search.trim().toLowerCase();
  if (!needle) return 1;
  return keywords?.some((keyword) => keyword.toLowerCase().includes(needle)) ? 1 : 0;
}
