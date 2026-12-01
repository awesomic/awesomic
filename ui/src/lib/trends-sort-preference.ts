import { STORAGE_KEYS } from "./storage-keys";

export type TrendsSortOption = "curated" | "newest" | "oldest";

/** Newest first, oldest last; curated category blocks are one Sort pick away. */
export const DEFAULT_TRENDS_SORT: TrendsSortOption = "newest";

const VALID_SORTS: readonly TrendsSortOption[] = ["curated", "newest", "oldest"];

export function parseTrendsSort(raw: string | null | undefined): TrendsSortOption | null {
  return raw && VALID_SORTS.includes(raw as TrendsSortOption) ? (raw as TrendsSortOption) : null;
}

/** The sort the viewer picked on Trends, or null when they never picked one. */
export function readStoredTrendsSort(): TrendsSortOption | null {
  try {
    return parseTrendsSort(globalThis.localStorage?.getItem(STORAGE_KEYS.trendsSortBy));
  } catch {
    // ignore storage access errors (private mode / disabled storage)
    return null;
  }
}

export function readTrendsSort(): TrendsSortOption {
  return readStoredTrendsSort() ?? DEFAULT_TRENDS_SORT;
}

export function writeTrendsSort(sort: TrendsSortOption): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEYS.trendsSortBy, sort);
  } catch {
    // ignore storage access errors
  }
}
