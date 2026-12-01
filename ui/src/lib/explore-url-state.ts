import { MADE_WITH_AWESOMIC_VISIBLE } from "./hosted-surfaces";
import { EXPLORE_PATH } from "./new-task-path";

export const EXPLORE_TYPES = ["featured", "made", "agents", "skills", "apps"] as const;

export type ExploreType = (typeof EXPLORE_TYPES)[number];

/** The types this edition shows: without "Made with Awesomic", `?type=made` reads as Featured. */
export const VISIBLE_EXPLORE_TYPES: readonly ExploreType[] = MADE_WITH_AWESOMIC_VISIBLE
  ? EXPLORE_TYPES
  : EXPLORE_TYPES.filter((type) => type !== "made");

export function readExploreType(params: URLSearchParams): ExploreType {
  const value = params.get("type");
  return VISIBLE_EXPLORE_TYPES.includes(value as ExploreType) ? (value as ExploreType) : "featured";
}

export function writeExploreType(params: URLSearchParams, type: ExploreType): URLSearchParams {
  const next = new URLSearchParams(params);
  if (type === "featured") next.delete("type");
  else next.set("type", type);
  if (type !== "skills") next.delete("category");
  return next;
}

/** A category link in the panel: switches the catalog type but keeps the page context (`project`, `task`, `from`) app details need. */
export function exploreCategoryHref(params: URLSearchParams, type: ExploreType): string {
  const next = writeExploreType(params, type);
  // A category belongs to the type it was picked in: switching type always starts it over.
  next.delete("category");
  const query = next.toString();
  return query ? `/explore?${query}` : "/explore";
}

export function legacyExploreRedirect(type: Exclude<ExploreType, "featured" | "agents">, search: string): string {
  const params = new URLSearchParams(search);
  params.set("type", type);
  return `/explore?${params.toString()}`;
}

export function legacyNewTaskRedirect(search: string, hash: string): string {
  return `${EXPLORE_PATH}${search}${hash}`;
}

/** The page context an app's details popup needs to bind a new connection where it was opened from. */
const APP_DETAIL_CONTEXT_PARAMS = ["project", "task", "from"] as const;

/** `/explore/apps/<key>` carrying the current `project` / `task` / `from`, so a connect started there stays scoped. */
export function exploreAppDetailHref(key: string, params: URLSearchParams): string {
  const context = new URLSearchParams();
  for (const name of APP_DETAIL_CONTEXT_PARAMS) {
    const value = params.get(name);
    if (value) context.set(name, value);
  }
  const query = context.toString();
  return `/explore/apps/${encodeURIComponent(key)}${query ? `?${query}` : ""}`;
}
