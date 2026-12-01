// Not in the open-source edition. Private source: same path.
import { notInstalledAsyncHandlers } from "@/ee/not-installed.ts";

export const ADMIN_FACTORY_SNAPSHOT_PATH = "/admin/factory/snapshot";

export function createAdminFactoryHandlers(..._deps: unknown[]) {
  return notInstalledAsyncHandlers(["handleSnapshot"]);
}
