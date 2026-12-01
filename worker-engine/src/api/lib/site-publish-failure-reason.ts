/**
 * Classify a stored `site_publishes.error` into a closed set of reasons safe to
 * show the site owner.
 *
 * The raw column is not safe to surface. It is the thrown `err.message`, which
 * carries workspace file names — one production row reads
 * `"…has no verified durable version: <someone's avatar>.png"` — and this
 * repository treats file names as customer data, not diagnostics. It also
 * carries infrastructure text an owner cannot act on. So the reason travels as
 * a code and the count of affected assets as a number; the paths stay
 * server-side.
 *
 * Only reasons with a live producer are classified. Publish failure plumbing
 * was deliberately removed for two classes on 2026-09-02 (`f28b0f55d`
 * missing-asset, `3a3e1d905` private-ref) and a third was fixed at its source
 * (#2226, `f7597a32a`, undurable uploads). Their historical rows are still in
 * the column, but they cannot recur, and a branch with no producer is dead code
 * whose only proof would be its own test. `unknown` is the one path for
 * anything new — including those classes, should their plumbing return.
 *
 * Live producers, verified by grep against non-test sources:
 * - `AmbiguousSitePublishAssetsError` — `agent/capabilities/site-management-tool.ts`
 * - connection/recovery failures — the pool and Postgres itself
 */

/** Reasons a publish attempt failed, as shown to the owner. */
export type SitePublishFailureReason = "ambiguous_assets" | "infrastructure" | "unknown";

export interface SitePublishFailureSummary {
  reason: SitePublishFailureReason;
  /** How many distinct assets the message named, when it named any. */
  asset_count: number | null;
}

/**
 * Count the quoted paths in a message that carries a JSON array of them.
 * `ambiguous_assets: ["/a.woff2","/b.woff2"]` → 2. Returns null when the shape
 * does not match, so a caller never reports a fabricated count. Only the first
 * line holds the array: the lines below name the colliding files for the agent.
 */
function countQuotedAssets(message: string): number | null {
  const array = message.split("\n", 1)[0]?.match(/\[(.*)\]/)?.[1];
  if (array === undefined) return null;
  const quoted = array.match(/"[^"]*"/g);
  return quoted ? new Set(quoted).size : null;
}

export function classifySitePublishFailure(error: string | null | undefined): SitePublishFailureSummary | null {
  if (!error || error.trim() === "") return null;

  // A superseded attempt is not a failure the owner needs to see: a newer
  // publish already replaced it, and that newer one carries its own outcome.
  if (/superseded/i.test(error)) return null;

  if (/^ambiguous_assets\b/i.test(error) || /AMBIGUOUS_SITE_ASSETS/.test(error)) {
    return { reason: "ambiguous_assets", asset_count: countQuotedAssets(error) };
  }
  if (/timeout exceeded when trying to connect|ECONNREFUSED|ETIMEDOUT|database system is in recovery/i.test(error)) {
    return { reason: "infrastructure", asset_count: null };
  }
  return { reason: "unknown", asset_count: null };
}
