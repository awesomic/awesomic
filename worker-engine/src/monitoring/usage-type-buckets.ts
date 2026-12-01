// worker-engine/src/monitoring/usage-type-buckets.ts
//
// The per-kind spend buckets every usage aggregate reports. Token, image,
// video, and connected-app ("Apps") usage each get their own bucket; every
// other kind falls into "other". One owner keeps the buckets disjoint, so
// token + image + video + apps + other always equals the total.

/** Usage kinds with a dedicated bucket. Anything not listed here is "other". */
const DEDICATED_BUCKET_TYPES = ["token", "image_gen", "video_gen", "connector_usage"] as const;

const OTHER_TYPE_PREDICATE_SQL = `ur.type NOT IN (${DEDICATED_BUCKET_TYPES.map((type) => `'${type}'`).join(", ")})`;

/**
 * SELECT-list columns for the per-kind buckets over `usage_records ur`:
 * `token_cost_usd`, `image_gen_cost_usd`, `video_gen_cost_usd`,
 * `connector_usage_cost_usd`, `other_cost_usd`.
 */
export function usageTypeCostColumnsSql(costExpr: string): string {
  const bucket = (predicate: string, alias: string) =>
    `COALESCE(SUM(CASE WHEN ${predicate} THEN ${costExpr} ELSE 0 END), 0) AS ${alias}`;
  return [
    ...DEDICATED_BUCKET_TYPES.map((type) => bucket(`ur.type = '${type}'`, `${type}_cost_usd`)),
    bucket(OTHER_TYPE_PREDICATE_SQL, "other_cost_usd"),
  ].join(",\n  ");
}
