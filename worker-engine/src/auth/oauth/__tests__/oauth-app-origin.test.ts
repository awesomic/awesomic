/**
 * The trusted Studio origin every OAuth login flow builds its callback URL and redirects from
 * (`resolveOAuthAppOrigin`): only `PUBLIC_APP_URL`, https in production.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { resolveOAuthAppOrigin } from "@/auth/oauth/oauth-core.ts";

const savedPublicAppUrl = process.env.PUBLIC_APP_URL;
afterEach(() => {
  if (savedPublicAppUrl === undefined) delete process.env.PUBLIC_APP_URL;
  else process.env.PUBLIC_APP_URL = savedPublicAppUrl;
});

describe("resolveOAuthAppOrigin scheme policy", () => {
  test("requires https in production; tolerates http off-production; rejects other schemes/malformed", () => {
    process.env.PUBLIC_APP_URL = "https://studio.test";
    expect(resolveOAuthAppOrigin(true)).toBe("https://studio.test"); // https in prod
    expect(resolveOAuthAppOrigin(false)).toBe("https://studio.test");

    process.env.PUBLIC_APP_URL = "http://studio.test";
    expect(resolveOAuthAppOrigin(true)).toBeNull(); // plaintext-HTTP rejected in prod (downgrade risk)
    expect(resolveOAuthAppOrigin(false)).toBe("http://studio.test"); // tolerated off-prod, matching loadMarketplaceConfig

    process.env.PUBLIC_APP_URL = "ftp://studio.test";
    expect(resolveOAuthAppOrigin(false)).toBeNull(); // non-http(s) scheme
    process.env.PUBLIC_APP_URL = "not-a-url";
    expect(resolveOAuthAppOrigin(true)).toBeNull(); // malformed → inert
    delete process.env.PUBLIC_APP_URL;
    expect(resolveOAuthAppOrigin(true)).toBeNull(); // absent → inert
  });
});
