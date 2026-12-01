// Not in the open-source edition. Private source: same path.
// Paid runtime-server routes are not here. The server still mounts the paths; each answers the
// not-installed 404 (the UI never asks: a project has no server in this edition).
import { notInstalledResponse } from "../../ee/not-installed.ts";

export function createRuntimeServerHandlers(_deps: Record<string, unknown>) {
  const notInstalled = async (_req: Request, _ctx: unknown): Promise<Response> => notInstalledResponse();
  return {
    handleQuote: notInstalled,
    handleCheckout: notInstalled,
    handleList: notInstalled,
    handleGet: notInstalled,
    handleEvents: notInstalled,
    handleAction: notInstalled,
    handleAdminList: notInstalled,
    handleAdminSignupOffers: notInstalled,
  };
}
