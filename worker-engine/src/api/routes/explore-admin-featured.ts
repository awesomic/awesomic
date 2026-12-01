// Not in the open-source edition. Private source: same path.
import type { PgPool } from "@/db/pool.ts";
import { notInstalledAsyncHandler } from "@/ee/not-installed.ts";

/** Explore Featured curation is an Awesomic staff tool: both admin routes answer the not-installed 404. */
export function createExploreAdminFeaturedHandlers(_pool: PgPool) {
  return { list: notInstalledAsyncHandler, replace: notInstalledAsyncHandler };
}
