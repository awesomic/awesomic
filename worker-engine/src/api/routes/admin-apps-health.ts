// Not in the open-source edition. Private source: same path.
import { notInstalledAsyncHandler } from "@/ee/not-installed.ts";

export const ADMIN_APPS_HEALTH_PATH = "/admin/apps/health";

export function createAdminAppsHealthHandler(..._deps: unknown[]) {
  return notInstalledAsyncHandler;
}
