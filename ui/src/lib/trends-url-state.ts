import { ALL_TRENDS_CATEGORY } from "./trends-discovery";
import { DEFAULT_TRENDS_SORT, parseTrendsSort, type TrendsSortOption } from "./trends-sort-preference";

/** How the flat Trends list lays out its cards; the grid is the default and is never written. */
export type TrendsViewMode = "grid" | "list";
const DEFAULT_TRENDS_VIEW: TrendsViewMode = "grid";

/** Only the named modes are admitted; anything else reads as the default grid. */
function parseTrendsView(value: string | null): TrendsViewMode {
  return value === "list" ? "list" : DEFAULT_TRENDS_VIEW;
}

/** `?copy=<trend id>`: a one-shot Remix resumed after sign-up; Explore queues the trend and drops the key. */
export const TREND_COPY_PARAM = "copy";

/** `?liked=1` opens the signed-in viewer's own Liked list. */
const LIKED_PARAM_VALUE = "1";

/**
 * The Trends view a URL describes. The URL is the source of truth so reload,
 * share, sign-in return and Back/Forward all land on the same view. A missing
 * key means its default: all categories, newest first, no search, no tag, no
 * model, not the Liked list.
 */
export interface TrendsUrlState {
  category: string;
  sort: TrendsSortOption;
  /** Raw search text as typed; the server trims and caps it. */
  q: string;
  /** The server owns tag spelling (case, Unicode form); the URL keeps what was linked. */
  tag: string;
  /** A trend model catalog id (lib/trend-models.ts); the server answers an unknown id with no results. */
  model: string;
  liked: boolean;
  /** Card layout (`?view=list`); grid when absent. */
  view: TrendsViewMode;
}

export function readTrendsUrlState(params: URLSearchParams): TrendsUrlState {
  return {
    category: params.get("category")?.trim() || ALL_TRENDS_CATEGORY,
    sort: parseTrendsSort(params.get("sort")) ?? DEFAULT_TRENDS_SORT,
    q: params.get("q") ?? "",
    tag: params.get("tag")?.trim() ?? "",
    model: params.get("model")?.trim() ?? "",
    liked: params.get("liked") === LIKED_PARAM_VALUE,
    view: parseTrendsView(params.get("view")),
  };
}

/**
 * Apply `patch` to a copy of `params`. Defaults are removed instead of written,
 * and every other key (such as the one-shot `copy`) is kept.
 */
export function writeTrendsUrlState(params: URLSearchParams, patch: Partial<TrendsUrlState>): URLSearchParams {
  const next = new URLSearchParams(params);
  const put = (key: string, value: string, isDefault: boolean) => {
    if (isDefault) next.delete(key);
    else next.set(key, value);
  };
  if (patch.category !== undefined) {
    const category = patch.category.trim();
    put("category", category, !category || category === ALL_TRENDS_CATEGORY);
  }
  if (patch.sort !== undefined) put("sort", patch.sort, patch.sort === DEFAULT_TRENDS_SORT);
  if (patch.q !== undefined) put("q", patch.q, !patch.q.trim());
  if (patch.tag !== undefined) {
    const tag = patch.tag.trim();
    put("tag", tag, !tag);
  }
  if (patch.model !== undefined) {
    const model = patch.model.trim();
    put("model", model, !model);
  }
  if (patch.liked !== undefined) put("liked", LIKED_PARAM_VALUE, !patch.liked);
  if (patch.view !== undefined) put("view", patch.view, patch.view === DEFAULT_TRENDS_VIEW);
  return next;
}

/**
 * The curated All view — no search, tag or model, curated order, every
 * category, not the Liked list — shows category blocks. Anything else is a flat grid.
 */
export function isTrendsSectionsView(state: TrendsUrlState): boolean {
  return (
    !state.liked &&
    state.category === ALL_TRENDS_CATEGORY &&
    state.sort === "curated" &&
    !state.q.trim() &&
    !state.tag &&
    !state.model
  );
}

function trendsHref(patch: Partial<TrendsUrlState>): string {
  const params = writeTrendsUrlState(new URLSearchParams(), patch);
  params.set("type", "made");
  return `/explore?${params.toString()}`;
}

export function trendsTagHref(tag: string): string {
  return trendsHref({ tag });
}

export function trendsCategoryHref(category: string): string {
  return trendsHref({ category });
}

/** A category block's own grid: the blocks are curated, so "See all" keeps that order. */
export function trendsCuratedCategoryHref(category: string): string {
  return trendsHref({ category, sort: "curated" });
}

export function trendsModelHref(model: string): string {
  return trendsHref({ model });
}
