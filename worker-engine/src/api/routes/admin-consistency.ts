// Not in the open-source edition. Private source: same path.
import { notInstalledAsyncHandlers } from "@/ee/not-installed.ts";

export function createAdminConsistencyHandlers(..._deps: unknown[]) {
  return notInstalledAsyncHandlers([
    "handleGetBrandFailRate",
    "handleGetLogoViolations",
    "handleGetFileUsage",
    "handleGetFactRatio",
  ]);
}
