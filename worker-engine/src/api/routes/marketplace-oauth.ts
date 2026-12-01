// Not in the open-source edition. Private source: same path.
//
// Social login through the Marketplace is not in this edition: its start, callback and status
// routes keep their paths and answer 404 not-installed. Email + password and the core OAuth
// providers are unaffected.
import { MARKETPLACE_OAUTH_HANDLERS, notInstalledHandlers } from "@/ee/not-installed.ts";

export function createMarketplaceOAuthHandlers(_deps: {
  issueSession: (
    req: Request,
    userId: string,
    redirectTo: string,
    method: never,
    accountCreated: boolean,
  ) => Promise<Response>;
  recordAccountCreated?: (client: unknown, req: Request, userId: string) => Promise<void>;
  [unused: string]: unknown;
}) {
  return notInstalledHandlers(MARKETPLACE_OAUTH_HANDLERS);
}

/** No Marketplace in this edition: there is no one to notify of a sign-in. */
export async function notifyMarketplaceSignInForUser(..._args: unknown[]): Promise<void> {}
