import { ALL_TRENDS_CATEGORY } from "@/lib/trends-discovery";
import { TREND_COPY_PARAM } from "@/lib/trends-url-state";

/**
 * Build the internal path an anonymous Trends visitor should return to after
 * signing in. Keeps the live filters (category, sort, tab) so the visitor lands
 * on the same view they left, and drops nothing else.
 *
 * `copy` is deliberately excluded: it is a one-shot instruction consumed on
 * arrival, and replaying it after auth would re-trigger a copy the visitor did
 * not ask for on this trip. The clone intent has its own stash for that.
 */
export function buildTrendsReturnPath(params: URLSearchParams): string {
  const next = new URLSearchParams();
  for (const [key, value] of params.entries()) {
    if (key === TREND_COPY_PARAM) continue;
    if (key === "category" && value === ALL_TRENDS_CATEGORY) continue;
    if (!value) continue;
    next.append(key, value);
  }
  next.set("type", "made");
  return `/explore?${next.toString()}`;
}

const TRENDS_LIST_PATH = /^\/explore(?:\?[^#\\]*)?$/;

/**
 * Where a Trend detail page's "Trends" breadcrumb leads: the filtered list the
 * visitor opened it from (`location.state.from`, set by the card), or the plain
 * list. Only an internal `/trends` list path is accepted, so router state can
 * never send the visitor to another page or origin.
 */
export function trendsReturnPathFromState(state: unknown): string {
  const from = typeof state === "object" && state !== null ? (state as { from?: unknown }).from : undefined;
  return typeof from === "string" && TRENDS_LIST_PATH.test(from) ? from : "/explore?type=made";
}
