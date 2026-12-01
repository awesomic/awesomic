// Not in the open-source edition. Private source: same path.
import { notInstalledAsyncHandlers } from "@/ee/not-installed.ts";

export function createAdminUsersHandlers(..._deps: unknown[]) {
  return notInstalledAsyncHandlers([
    "handleListUsers",
    "handleGetUser",
    "handleUpdateRole",
    "handleUpdateUser",
    "handleGrantCredits",
    "handleImpersonateUser",
  ]);
}
