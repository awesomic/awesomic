// Not in the open-source edition. Private source: same path.
//
// Featured never borrows Awesomic Production's public trends here: an empty curated list stays
// empty and shows its empty state. No request leaves the instance.
import type { PgPool } from "@/db/pool.ts";
import type { ExploreCardWire } from "@/explore/wire.ts";

export function createFallbackTrendsLoader(_deps: { pool: Pick<PgPool, "query">; publicAppUrl: string }) {
  return {
    load(): Promise<ExploreCardWire[]> {
      return Promise.resolve([]);
    },
  };
}

export type FallbackTrendsLoader = ReturnType<typeof createFallbackTrendsLoader>;
