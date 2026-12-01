// Not in the open-source edition. Private source: same path.
// No native (app) push here. The server still mounts the paths; each answers the not-installed 404
// (only the native app shell calls them, and it is not part of this edition).
import { notInstalledResponse } from "../../ee/not-installed.ts";

export function createNativePushTokenRoutes(_pool: unknown) {
  const notInstalled = async (_req: Request, _ctx: unknown): Promise<Response> => notInstalledResponse();
  return { create: notInstalled, remove: notInstalled };
}
