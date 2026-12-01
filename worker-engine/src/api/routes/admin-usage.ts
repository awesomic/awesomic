// Not in the open-source edition. Private source: same path.
import { notInstalledAsyncHandlers } from "@/ee/not-installed.ts";

export const ADMIN_USER_USAGE_PATH_PREFIX = "/admin/usage/users/";

export function createAdminUsageHandlers(..._deps: unknown[]) {
  return notInstalledAsyncHandlers([
    "handleGetSummary",
    "handleGetByUser",
    "handleGetTeamProfitability",
    "handleGetRetentionCohorts",
    "handleGetByModel",
    "handleGetByRole",
    "handleGetByTask",
    "handleGetDaily",
    "handleGetCacheStats",
    "handleGetRunUsage",
    "routeUserUsagePath",
  ]);
}
