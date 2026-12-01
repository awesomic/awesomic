// Not in the open-source edition. Private source: same path.
import { notInstalledAsyncHandlers } from "@/ee/not-installed.ts";

export const ADMIN_CHAT_HEALTH_PATH = "/admin/chat-health";

export function createAdminChatHealthHandlers(..._deps: unknown[]) {
  return notInstalledAsyncHandlers(["handleRequest"]);
}
